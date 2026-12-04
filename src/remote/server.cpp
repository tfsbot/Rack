// Minimal HTTP/1.1 + WebSocket (RFC 6455) server for the remote control service.
// Single network thread, non-blocking sockets, poll(). No engine access here:
// requests are handed to the UI thread through serverPoll()/serverSend().
#include "server.hpp"

#include <common.hpp>
#include <logger.hpp>
#include <system.hpp>

#include <atomic>
#include <cstring>
#include <fstream>
#include <map>
#include <mutex>
#include <sstream>
#include <thread>

#if defined ARCH_LIN || defined ARCH_MAC
	#include <arpa/inet.h>
	#include <errno.h>
	#include <fcntl.h>
	#include <netinet/in.h>
	#include <netinet/tcp.h>
	#include <poll.h>
	#include <sys/socket.h>
	#include <unistd.h>
	#define REMOTE_SUPPORTED 1
#endif


namespace rack {
namespace remote {


static std::mutex inMutex;
static std::vector<Event> inbox;
static std::mutex outMutex;
static std::vector<std::pair<int, std::string>> outbox;


#if REMOTE_SUPPORTED

static const size_t MAX_REQUEST_SIZE = 1 << 20;
static const size_t MAX_MESSAGE_SIZE = 4 << 20;
static const size_t MAX_CONNS = 64;
static const char* WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

static std::thread thread;
static std::atomic<bool> running(false);
static int listenFd = -1;
static int wakePipe[2] = {-1, -1};
static std::string wwwDir;


struct Conn {
	int id = 0;
	int fd = -1;
	/** Upgraded to WebSocket. */
	bool ws = false;
	/** HTTP `POST /api` request is waiting for its reply from the UI thread. */
	bool awaitingApi = false;
	bool closeAfterWrite = false;
	bool dead = false;
	std::string in;
	std::string out;
	std::string frag;
	int fragOpcode = 0;
};


static void pushEvent(EventType type, int connId, const std::string& text = "", bool http = false) {
	Event e;
	e.type = type;
	e.connId = connId;
	e.text = text;
	e.http = http;
	std::lock_guard<std::mutex> lock(inMutex);
	inbox.push_back(e);
}


static void wake() {
	if (wakePipe[1] >= 0) {
		char c = 1;
		ssize_t r = write(wakePipe[1], &c, 1);
		(void) r;
	}
}


// SHA-1, used only for the WebSocket handshake.
static uint32_t rol(uint32_t x, int n) {
	return (x << n) | (x >> (32 - n));
}

static std::string sha1(const std::string& data) {
	uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
	std::string msg = data;
	uint64_t bitLen = (uint64_t) data.size() * 8;
	msg += (char) 0x80;
	while (msg.size() % 64 != 56)
		msg += (char) 0;
	for (int i = 7; i >= 0; i--)
		msg += (char) ((bitLen >> (i * 8)) & 0xff);

	for (size_t chunk = 0; chunk < msg.size(); chunk += 64) {
		const uint8_t* p = (const uint8_t*) msg.data() + chunk;
		uint32_t w[80];
		for (int i = 0; i < 16; i++)
			w[i] = (uint32_t) p[4 * i] << 24 | (uint32_t) p[4 * i + 1] << 16 | (uint32_t) p[4 * i + 2] << 8 | (uint32_t) p[4 * i + 3];
		for (int i = 16; i < 80; i++)
			w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
		uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
		for (int i = 0; i < 80; i++) {
			uint32_t f, k;
			if (i < 20) {
				f = (b & c) | (~b & d);
				k = 0x5A827999;
			}
			else if (i < 40) {
				f = b ^ c ^ d;
				k = 0x6ED9EBA1;
			}
			else if (i < 60) {
				f = (b & c) | (b & d) | (c & d);
				k = 0x8F1BBCDC;
			}
			else {
				f = b ^ c ^ d;
				k = 0xCA62C1D6;
			}
			uint32_t t = rol(a, 5) + f + e + k + w[i];
			e = d;
			d = c;
			c = rol(b, 30);
			b = a;
			a = t;
		}
		h[0] += a;
		h[1] += b;
		h[2] += c;
		h[3] += d;
		h[4] += e;
	}

	std::string out;
	for (int i = 0; i < 5; i++)
		for (int j = 3; j >= 0; j--)
			out += (char) ((h[i] >> (j * 8)) & 0xff);
	return out;
}


static std::string base64(const std::string& data) {
	static const char* chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	std::string out;
	size_t i = 0;
	while (i + 2 < data.size()) {
		uint32_t n = (uint8_t) data[i] << 16 | (uint8_t) data[i + 1] << 8 | (uint8_t) data[i + 2];
		out += chars[(n >> 18) & 63];
		out += chars[(n >> 12) & 63];
		out += chars[(n >> 6) & 63];
		out += chars[n & 63];
		i += 3;
	}
	size_t rest = data.size() - i;
	if (rest == 1) {
		uint32_t n = (uint8_t) data[i] << 16;
		out += chars[(n >> 18) & 63];
		out += chars[(n >> 12) & 63];
		out += "==";
	}
	else if (rest == 2) {
		uint32_t n = (uint8_t) data[i] << 16 | (uint8_t) data[i + 1] << 8;
		out += chars[(n >> 18) & 63];
		out += chars[(n >> 12) & 63];
		out += chars[(n >> 6) & 63];
		out += '=';
	}
	return out;
}


static std::string wsFrame(int opcode, const std::string& payload) {
	std::string f;
	f += (char) (0x80 | opcode);
	size_t len = payload.size();
	if (len < 126) {
		f += (char) len;
	}
	else if (len < 65536) {
		f += (char) 126;
		f += (char) ((len >> 8) & 0xff);
		f += (char) (len & 0xff);
	}
	else {
		f += (char) 127;
		for (int i = 7; i >= 0; i--)
			f += (char) (((uint64_t) len >> (i * 8)) & 0xff);
	}
	f += payload;
	return f;
}


static std::string httpResponse(int status, const std::string& reason, const std::string& contentType, const std::string& body, const std::string& extraHeaders = "") {
	std::ostringstream s;
	s << "HTTP/1.1 " << status << " " << reason << "\r\n";
	s << "Content-Type: " << contentType << "\r\n";
	s << "Content-Length: " << body.size() << "\r\n";
	s << "Cache-Control: no-cache\r\n";
	s << "Connection: close\r\n";
	s << extraHeaders;
	s << "\r\n";
	s << body;
	return s.str();
}


static void httpError(Conn& c, int status, const std::string& reason) {
	c.out += httpResponse(status, reason, "text/plain", reason + "\n");
	c.closeAfterWrite = true;
	c.in.clear();
}


static std::string toLower(std::string s) {
	for (char& ch : s)
		ch = std::tolower((unsigned char) ch);
	return s;
}


static std::string trim(const std::string& s) {
	size_t a = s.find_first_not_of(" \t");
	if (a == std::string::npos)
		return "";
	size_t b = s.find_last_not_of(" \t\r");
	return s.substr(a, b - a + 1);
}


static std::string contentTypeFor(const std::string& path) {
	struct {
		const char* ext;
		const char* type;
	} types[] = {
		{".html", "text/html; charset=utf-8"},
		{".js", "text/javascript; charset=utf-8"},
		{".css", "text/css; charset=utf-8"},
		{".json", "application/json"},
		{".svg", "image/svg+xml"},
		{".png", "image/png"},
		{".ico", "image/x-icon"},
		{".woff2", "font/woff2"},
	};
	for (auto& t : types) {
		size_t n = std::strlen(t.ext);
		if (path.size() >= n && path.compare(path.size() - n, n, t.ext) == 0)
			return t.type;
	}
	return "application/octet-stream";
}


static void serveStatic(Conn& c, std::string path, bool head) {
	c.closeAfterWrite = true;
	// No percent-decoding, no parent traversal, no backslashes.
	if (path.empty() || path[0] != '/' || path.find("..") != std::string::npos || path.find('\\') != std::string::npos || path.find('%') != std::string::npos) {
		httpError(c, 400, "Bad Request");
		return;
	}
	if (path.back() == '/')
		path += "index.html";
	std::string file = wwwDir + path;
	if (system::isDirectory(file)) {
		c.out += httpResponse(301, "Moved Permanently", "text/plain", "", "Location: " + path + "/\r\n");
		return;
	}
	std::ifstream f(file, std::ios::binary);
	if (!f) {
		httpError(c, 404, "Not Found");
		return;
	}
	std::ostringstream body;
	body << f.rdbuf();
	std::string response = httpResponse(200, "OK", contentTypeFor(path), body.str());
	if (head)
		response.resize(response.find("\r\n\r\n") + 4);
	c.out += response;
}


/** Handles one HTTP request from c.in. Returns true if another request may follow in the buffer. */
static bool processHttp(Conn& c) {
	size_t headerEnd = c.in.find("\r\n\r\n");
	if (headerEnd == std::string::npos) {
		if (c.in.size() > 65536)
			httpError(c, 431, "Request Header Fields Too Large");
		return false;
	}

	std::istringstream lines(c.in.substr(0, headerEnd));
	std::string requestLine;
	std::getline(lines, requestLine);
	std::istringstream rl(requestLine);
	std::string method, target, version;
	rl >> method >> target >> version;

	std::map<std::string, std::string> headers;
	std::string line;
	while (std::getline(lines, line)) {
		size_t colon = line.find(':');
		if (colon == std::string::npos)
			continue;
		headers[toLower(trim(line.substr(0, colon)))] = trim(line.substr(colon + 1));
	}

	size_t contentLength = 0;
	if (headers.count("content-length"))
		contentLength = std::strtoul(headers["content-length"].c_str(), NULL, 10);
	if (contentLength > MAX_REQUEST_SIZE) {
		httpError(c, 413, "Payload Too Large");
		return false;
	}
	if (c.in.size() < headerEnd + 4 + contentLength)
		return false;
	std::string body = c.in.substr(headerEnd + 4, contentLength);
	c.in.erase(0, headerEnd + 4 + contentLength);

	std::string path = target.substr(0, target.find('?'));

	if (path == "/ws") {
		std::string key = headers["sec-websocket-key"];
		if (method != "GET" || toLower(headers["upgrade"]) != "websocket" || key.empty()) {
			httpError(c, 400, "Bad Request");
			return false;
		}
		std::string accept = base64(sha1(key + WS_GUID));
		c.out += "HTTP/1.1 101 Switching Protocols\r\n"
			"Upgrade: websocket\r\n"
			"Connection: Upgrade\r\n"
			"Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
		c.ws = true;
		pushEvent(EVENT_OPEN, c.id);
		return true;
	}

	if (path == "/api") {
		if (method != "POST") {
			httpError(c, 405, "Method Not Allowed");
			return false;
		}
		c.awaitingApi = true;
		pushEvent(EVENT_MESSAGE, c.id, body, true);
		return false;
	}

	if (method == "GET" || method == "HEAD") {
		serveStatic(c, path, method == "HEAD");
		return false;
	}

	httpError(c, 405, "Method Not Allowed");
	return false;
}


/** Handles one WebSocket frame from c.in. Returns true if a complete frame was consumed. */
static bool processWsFrame(Conn& c) {
	if (c.in.size() < 2)
		return false;
	uint8_t b0 = c.in[0];
	uint8_t b1 = c.in[1];
	bool fin = b0 & 0x80;
	int opcode = b0 & 0x0f;
	bool masked = b1 & 0x80;
	uint64_t len = b1 & 0x7f;
	size_t pos = 2;
	if (len == 126) {
		if (c.in.size() < 4)
			return false;
		len = (uint64_t) (uint8_t) c.in[2] << 8 | (uint8_t) c.in[3];
		pos = 4;
	}
	else if (len == 127) {
		if (c.in.size() < 10)
			return false;
		len = 0;
		for (int i = 0; i < 8; i++)
			len = len << 8 | (uint8_t) c.in[2 + i];
		pos = 10;
	}
	// Clients must mask frames (RFC 6455 5.1).
	if (!masked || len > MAX_MESSAGE_SIZE) {
		c.dead = true;
		return false;
	}
	if (c.in.size() < pos + 4 + len)
		return false;
	uint8_t mask[4];
	std::memcpy(mask, c.in.data() + pos, 4);
	pos += 4;
	std::string payload = c.in.substr(pos, len);
	for (size_t i = 0; i < payload.size(); i++)
		payload[i] ^= mask[i % 4];
	c.in.erase(0, pos + len);

	switch (opcode) {
		case 0x0: // continuation
			c.frag += payload;
			if (c.frag.size() > MAX_MESSAGE_SIZE) {
				c.dead = true;
				return false;
			}
			if (fin) {
				if (c.fragOpcode == 0x1)
					pushEvent(EVENT_MESSAGE, c.id, c.frag);
				c.frag.clear();
				c.fragOpcode = 0;
			}
			break;
		case 0x1: // text
		case 0x2: // binary (ignored)
			if (fin) {
				if (opcode == 0x1)
					pushEvent(EVENT_MESSAGE, c.id, payload);
			}
			else {
				c.frag = payload;
				c.fragOpcode = opcode;
			}
			break;
		case 0x8: // close
			c.out += wsFrame(0x8, payload.substr(0, 2));
			c.closeAfterWrite = true;
			c.in.clear();
			return false;
		case 0x9: // ping
			c.out += wsFrame(0xA, payload);
			break;
		case 0xA: // pong
			break;
		default:
			c.dead = true;
			return false;
	}
	return true;
}


static void processInput(Conn& c) {
	while (!c.dead && !c.closeAfterWrite) {
		if (c.ws) {
			if (!processWsFrame(c))
				break;
		}
		else {
			// One HTTP request at a time; ignore anything pipelined behind an API call.
			if (c.awaitingApi)
				break;
			if (!processHttp(c))
				break;
		}
	}
}


/** Makes the fd non-blocking and close-on-exec. Without close-on-exec, programs Rack
starts (xdg-open for a browser link, then the browser itself) inherit the listening
socket and keep the port taken after Rack exits, so the next Rack can't listen. */
static void setNonBlocking(int fd) {
	int flags = fcntl(fd, F_GETFL, 0);
	fcntl(fd, F_SETFL, flags | O_NONBLOCK);
	int fdFlags = fcntl(fd, F_GETFD, 0);
	fcntl(fd, F_SETFD, fdFlags | FD_CLOEXEC);
}


static void run() {
	system::setThreadName("Remote");
	std::map<int, Conn> conns;
	int nextConnId = 1;
	char buf[65536];

	while (running) {
		// Move replies from the UI thread into connection buffers
		std::vector<std::pair<int, std::string>> pending;
		{
			std::lock_guard<std::mutex> lock(outMutex);
			pending.swap(outbox);
		}
		for (auto& p : pending) {
			auto it = conns.find(p.first);
			if (it == conns.end())
				continue;
			Conn& c = it->second;
			if (c.ws) {
				c.out += wsFrame(0x1, p.second);
			}
			else if (c.awaitingApi) {
				c.out += httpResponse(200, "OK", "application/json", p.second);
				c.awaitingApi = false;
				c.closeAfterWrite = true;
			}
		}

		std::vector<pollfd> fds;
		std::vector<int> ids;
		fds.push_back({listenFd, POLLIN, 0});
		fds.push_back({wakePipe[0], POLLIN, 0});
		for (auto& kv : conns) {
			short events = POLLIN;
			if (!kv.second.out.empty())
				events |= POLLOUT;
			fds.push_back({kv.second.fd, events, 0});
			ids.push_back(kv.first);
		}

		int n = poll(fds.data(), fds.size(), 250);
		if (n < 0) {
			if (errno == EINTR)
				continue;
			WARN("Remote: poll() failed: %s", std::strerror(errno));
			break;
		}

		if (fds[1].revents & POLLIN) {
			while (read(wakePipe[0], buf, sizeof(buf)) > 0) {}
		}

		if (fds[0].revents & POLLIN) {
			while (true) {
				int fd = accept(listenFd, NULL, NULL);
				if (fd < 0)
					break;
				if (conns.size() >= MAX_CONNS) {
					close(fd);
					continue;
				}
				setNonBlocking(fd);
				int one = 1;
				setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
#ifdef SO_NOSIGPIPE
				setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
				Conn c;
				c.id = nextConnId++;
				c.fd = fd;
				conns[c.id] = c;
			}
		}

		for (size_t i = 0; i < ids.size(); i++) {
			Conn& c = conns[ids[i]];
			short re = fds[i + 2].revents;

			if (re & POLLIN) {
				while (true) {
					ssize_t r = recv(c.fd, buf, sizeof(buf), 0);
					if (r > 0) {
						c.in.append(buf, r);
						if (c.in.size() > MAX_MESSAGE_SIZE + 65536) {
							c.dead = true;
							break;
						}
					}
					else if (r == 0) {
						c.dead = true;
						break;
					}
					else {
						if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
							c.dead = true;
						break;
					}
				}
				if (!c.dead)
					processInput(c);
			}
			else if (re & (POLLERR | POLLHUP | POLLNVAL)) {
				c.dead = true;
			}

			if (!c.dead && !c.out.empty()) {
#ifdef MSG_NOSIGNAL
				int flags = MSG_NOSIGNAL;
#else
				int flags = 0;
#endif
				ssize_t w = send(c.fd, c.out.data(), c.out.size(), flags);
				if (w > 0)
					c.out.erase(0, w);
				else if (w < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
					c.dead = true;
			}
			if (c.out.empty() && c.closeAfterWrite)
				c.dead = true;
		}

		for (auto it = conns.begin(); it != conns.end();) {
			if (it->second.dead) {
				close(it->second.fd);
				if (it->second.ws)
					pushEvent(EVENT_CLOSE, it->first);
				it = conns.erase(it);
			}
			else {
				++it;
			}
		}
	}

	for (auto& kv : conns)
		close(kv.second.fd);
}


bool serverStart(const std::string& host, int port, const std::string& wwwDirArg) {
	wwwDir = wwwDirArg;

	sockaddr_in addr;
	std::memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_port = htons(port);
	if (inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1) {
		WARN("Remote: invalid bind address %s", host.c_str());
		return false;
	}

	listenFd = socket(AF_INET, SOCK_STREAM, 0);
	if (listenFd < 0) {
		WARN("Remote: socket() failed: %s", std::strerror(errno));
		return false;
	}
	int one = 1;
	setsockopt(listenFd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	if (bind(listenFd, (sockaddr*) &addr, sizeof(addr)) < 0 || listen(listenFd, 16) < 0) {
		WARN("Remote: could not listen on %s:%d: %s", host.c_str(), port, std::strerror(errno));
		close(listenFd);
		listenFd = -1;
		return false;
	}
	setNonBlocking(listenFd);

	if (pipe(wakePipe) < 0) {
		WARN("Remote: pipe() failed: %s", std::strerror(errno));
		close(listenFd);
		listenFd = -1;
		return false;
	}
	setNonBlocking(wakePipe[0]);
	setNonBlocking(wakePipe[1]);

	running = true;
	thread = std::thread(run);
	return true;
}


void serverStop() {
	if (!running)
		return;
	running = false;
	wake();
	if (thread.joinable())
		thread.join();
	close(listenFd);
	close(wakePipe[0]);
	close(wakePipe[1]);
	listenFd = -1;
	wakePipe[0] = wakePipe[1] = -1;
	std::lock_guard<std::mutex> lockIn(inMutex);
	inbox.clear();
	std::lock_guard<std::mutex> lockOut(outMutex);
	outbox.clear();
}


void serverSend(int connId, const std::string& text) {
	{
		std::lock_guard<std::mutex> lock(outMutex);
		outbox.push_back(std::make_pair(connId, text));
	}
	wake();
}

#else // !REMOTE_SUPPORTED

bool serverStart(const std::string& host, int port, const std::string& wwwDir) {
	WARN("Remote control is not supported on this platform");
	return false;
}

void serverStop() {}

void serverSend(int connId, const std::string& text) {}

#endif


void serverPoll(std::vector<Event>& out) {
	std::lock_guard<std::mutex> lock(inMutex);
	out.insert(out.end(), inbox.begin(), inbox.end());
	inbox.clear();
}


} // namespace remote
} // namespace rack
