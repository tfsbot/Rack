#pragma once
// Internal interface between the network thread (server.cpp) and the UI-thread API (api.cpp).
#include <string>
#include <vector>
#include <cstdint>


namespace rack {
namespace remote {


enum EventType {
	/** A WebSocket client connected. */
	EVENT_OPEN,
	/** A request arrived: a WebSocket text message or the body of `POST /api`. */
	EVENT_MESSAGE,
	/** A WebSocket client disconnected. */
	EVENT_CLOSE,
};

struct Event {
	EventType type;
	int connId;
	std::string text;
	/** The message came from `POST /api`, so it must always get exactly one reply. */
	bool http;
};


/** Starts listening. Returns false if the socket could not be opened. */
bool serverStart(const std::string& host, int port, const std::string& wwwDir);
void serverStop();
/** Moves all received events into `out`. Thread safe. */
void serverPoll(std::vector<Event>& out);
/** Queues a JSON text reply to a connection. For HTTP API requests this completes the response. Thread safe. */
void serverSend(int connId, const std::string& text);


} // namespace remote
} // namespace rack
