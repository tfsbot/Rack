// Remote control API. Everything here runs on the UI thread (or the headless pump thread),
// so it may touch the engine, patch manager and scene like any other UI code.
//
// Protocol: JSON objects, one per WebSocket text message or `POST /api` body.
//   request:  {"id": 1, "cmd": "setParam", "moduleId": 123, "paramId": 0, "value": 0.5}
//   reply:    {"id": 1, "ok": true, "result": ...}  or  {"id": 1, "ok": false, "error": "..."}
// WebSocket requests without "id" get no reply on success (fire-and-forget for fast slider updates).
// Events pushed to subscribed WebSocket clients:
//   {"event": "params", "changes": [[moduleId, paramId, value, displayString], ...]}
//   {"event": "modules", "patch": "/path/to/patch.vcv"}
//   {"event": "surface", "version": 3}   (touch surface layout replaced; fetch it with getSurface)
#include <remote.hpp>
#include "server.hpp"

#include <app/Knob.hpp>
#include <app/ModuleWidget.hpp>
#include <app/RackWidget.hpp>
#include <app/Scene.hpp>
#include <app/SliderKnob.hpp>
#include <app/Switch.hpp>
#include <asset.hpp>
#include <context.hpp>
#include <engine/Engine.hpp>
#include <engine/Module.hpp>
#include <engine/ParamQuantity.hpp>
#include <history.hpp>
#include <patch.hpp>
#include <plugin/Model.hpp>
#include <plugin/Plugin.hpp>
#include <settings.hpp>
#include <system.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <map>
#include <mutex>
#include <set>
#include <thread>


namespace rack {
namespace remote {


static const int API_VERSION = 1;
static const double SCAN_PERIOD = 1 / 30.0;

typedef std::pair<int64_t, int> ParamKey;

struct Client {
	bool subscribed = false;
	bool all = false;
	std::set<ParamKey> params;
	std::map<ParamKey, float> last;
};

static bool started = false;
static std::map<int, Client> clients;
static std::vector<int64_t> lastModuleIds;
static std::string lastPatchPath;
static double lastScanTime = 0.0;
static std::thread pumpThread;
static std::atomic<bool> pumpRunning(false);

// Touch surface layout. Opaque JSON owned by the web app, stored in the patch as "remoteSurface".
// Guarded by a mutex because patch save/load may run outside step() (e.g. the final autosave).
static std::mutex surfaceMutex;
static json_t* surface = NULL;
static int surfaceVersion = 0;
static int lastSentSurfaceVersion = 0;


json_t* surfaceToJson() {
	std::lock_guard<std::mutex> lock(surfaceMutex);
	return surface ? json_deep_copy(surface) : NULL;
}


void surfaceFromJson(json_t* surfaceJ) {
	std::lock_guard<std::mutex> lock(surfaceMutex);
	if (surface)
		json_decref(surface);
	surface = json_is_object(surfaceJ) ? json_deep_copy(surfaceJ) : NULL;
	surfaceVersion++;
}


static int getSurfaceVersion() {
	std::lock_guard<std::mutex> lock(surfaceMutex);
	return surfaceVersion;
}


static json_t* jsonNumber(float f) {
	return std::isfinite(f) ? json_real(f) : json_null();
}


static std::string dump(json_t* j) {
	char* s = json_dumps(j, JSON_COMPACT);
	std::string out = s ? s : "null";
	std::free(s);
	return out;
}


static int64_t getInt(json_t* reqJ, const char* key) {
	json_t* j = json_object_get(reqJ, key);
	if (!json_is_number(j))
		throw Exception("Missing number \"%s\"", key);
	return (int64_t) json_number_value(j);
}


static std::string getString(json_t* reqJ, const char* key) {
	json_t* j = json_object_get(reqJ, key);
	if (!json_is_string(j))
		throw Exception("Missing string \"%s\"", key);
	return json_string_value(j);
}


static engine::Module* findModule(int64_t moduleId) {
	engine::Module* m = APP->engine->getModule(moduleId);
	if (!m)
		throw Exception("No module with id %lld", (long long) moduleId);
	return m;
}


static engine::ParamQuantity* findParam(engine::Module* m, int paramId) {
	if (paramId < 0 || paramId >= (int) m->paramQuantities.size() || !m->paramQuantities[paramId])
		throw Exception("Module %lld has no param %d", (long long) m->id, paramId);
	return m->paramQuantities[paramId];
}


static app::ModuleWidget* findModuleWidget(int64_t moduleId) {
	if (!APP->scene || !APP->scene->rack)
		return NULL;
	return APP->scene->rack->getModule(moduleId);
}


/** What kind of control the module panel uses for this param, so the touch surface can pick a matching control. */
static const char* paramKind(app::ModuleWidget* mw, engine::ParamQuantity* pq, int paramId) {
	app::ParamWidget* pw = mw ? mw->getParam(paramId) : NULL;
	if (app::Switch* sw = dynamic_cast<app::Switch*>(pw))
		return sw->momentary ? "button" : "switch";
	if (dynamic_cast<app::SliderKnob*>(pw))
		return "slider";
	if (dynamic_cast<app::Knob*>(pw))
		return "knob";
	if (dynamic_cast<engine::SwitchQuantity*>(pq))
		return "switch";
	return "knob";
}


static json_t* paramJson(engine::Module* m, int paramId, app::ModuleWidget* mw) {
	engine::ParamQuantity* pq = m->paramQuantities[paramId];
	json_t* pJ = json_object();
	json_object_set_new(pJ, "id", json_integer(paramId));
	json_object_set_new(pJ, "name", json_string(pq->getLabel().c_str()));
	json_object_set_new(pJ, "unit", json_string(pq->getUnit().c_str()));
	json_object_set_new(pJ, "min", jsonNumber(pq->getMinValue()));
	json_object_set_new(pJ, "max", jsonNumber(pq->getMaxValue()));
	json_object_set_new(pJ, "default", jsonNumber(pq->getDefaultValue()));
	json_object_set_new(pJ, "value", jsonNumber(pq->getValue()));
	json_object_set_new(pJ, "display", json_string(pq->getDisplayValueString().c_str()));
	json_object_set_new(pJ, "snap", json_boolean(pq->snapEnabled));
	json_object_set_new(pJ, "kind", json_string(paramKind(mw, pq, paramId)));
	if (engine::SwitchQuantity* sq = dynamic_cast<engine::SwitchQuantity*>(pq)) {
		json_t* labelsJ = json_array();
		for (const std::string& label : sq->labels)
			json_array_append_new(labelsJ, json_string(label.c_str()));
		json_object_set_new(pJ, "labels", labelsJ);
	}
	return pJ;
}


static json_t* moduleJson(engine::Module* m) {
	app::ModuleWidget* mw = findModuleWidget(m->id);
	json_t* mJ = json_object();
	json_object_set_new(mJ, "id", json_integer(m->id));
	if (m->model) {
		json_object_set_new(mJ, "model", json_string(m->model->slug.c_str()));
		json_object_set_new(mJ, "name", json_string(m->model->name.c_str()));
		if (m->model->plugin) {
			json_object_set_new(mJ, "plugin", json_string(m->model->plugin->slug.c_str()));
			json_object_set_new(mJ, "pluginName", json_string(m->model->plugin->name.c_str()));
		}
	}
	if (mw) {
		json_t* posJ = json_array();
		json_array_append_new(posJ, json_real(mw->box.pos.x));
		json_array_append_new(posJ, json_real(mw->box.pos.y));
		json_object_set_new(mJ, "pos", posJ);
	}
	json_t* paramsJ = json_array();
	for (int i = 0; i < (int) m->paramQuantities.size(); i++) {
		if (m->paramQuantities[i])
			json_array_append_new(paramsJ, paramJson(m, i, mw));
	}
	json_object_set_new(mJ, "params", paramsJ);
	return mJ;
}


/** Modules in rack order: top to bottom, left to right (engine order when headless). */
static std::vector<engine::Module*> getModulesInRackOrder() {
	std::vector<engine::Module*> modules;
	for (int64_t id : APP->engine->getModuleIds()) {
		engine::Module* m = APP->engine->getModule(id);
		if (m)
			modules.push_back(m);
	}
	if (APP->scene && APP->scene->rack) {
		std::map<int64_t, math::Vec> pos;
		for (engine::Module* m : modules) {
			app::ModuleWidget* mw = findModuleWidget(m->id);
			pos[m->id] = mw ? mw->box.pos : math::Vec();
		}
		std::stable_sort(modules.begin(), modules.end(), [&](engine::Module* a, engine::Module* b) {
			math::Vec pa = pos[a->id], pb = pos[b->id];
			if (pa.y != pb.y)
				return pa.y < pb.y;
			return pa.x < pb.x;
		});
	}
	return modules;
}


static std::string patchesDir() {
	return asset::user("patches");
}


static bool endsWith(const std::string& s, const std::string& suffix) {
	return s.size() >= suffix.size() && s.compare(s.size() - suffix.size(), suffix.size(), suffix) == 0;
}


/** A relative file name with the given extension that can't escape its directory. */
static bool isSafeRelativeName(const std::string& name, const std::string& extension) {
	return !name.empty() && name[0] != '/' && name.find("..") == std::string::npos && name.find('\\') == std::string::npos && endsWith(name, extension);
}


/** Files with the given extension under `dir` (recursively), as sorted paths relative to `dir`. */
static json_t* listFilesJson(const std::string& dir, const std::string& extension) {
	json_t* filesJ = json_array();
	if (!system::isDirectory(dir))
		return filesJ;
	std::vector<std::string> entries = system::getEntries(dir, -1);
	std::sort(entries.begin(), entries.end());
	for (const std::string& entry : entries) {
		if (endsWith(entry, extension) && system::isFile(entry) && entry.size() > dir.size() + 1) {
			std::string rel = entry.substr(dir.size() + 1);
			json_array_append_new(filesJ, json_string(rel.c_str()));
		}
	}
	return filesJ;
}


/** Collects the current value of each param a client watches, as [[moduleId, paramId, value, display], ...], and updates client.last. */
static json_t* collectChanges(Client& client, const std::map<int64_t, engine::Module*>& modules, bool force) {
	json_t* changesJ = json_array();
	auto check = [&](engine::Module* m, int paramId) {
		if (paramId < 0 || paramId >= (int) m->paramQuantities.size() || !m->paramQuantities[paramId])
			return;
		engine::ParamQuantity* pq = m->paramQuantities[paramId];
		ParamKey key(m->id, paramId);
		float v = pq->getValue();
		auto it = client.last.find(key);
		if (!force && it != client.last.end() && it->second == v)
			return;
		client.last[key] = v;
		json_t* cJ = json_array();
		json_array_append_new(cJ, json_integer(m->id));
		json_array_append_new(cJ, json_integer(paramId));
		json_array_append_new(cJ, jsonNumber(v));
		json_array_append_new(cJ, json_string(pq->getDisplayValueString().c_str()));
		json_array_append_new(changesJ, cJ);
	};
	if (client.all) {
		for (auto& kv : modules)
			for (int i = 0; i < (int) kv.second->paramQuantities.size(); i++)
				check(kv.second, i);
	}
	else {
		for (const ParamKey& key : client.params) {
			auto it = modules.find(key.first);
			if (it != modules.end())
				check(it->second, key.second);
		}
	}
	return changesJ;
}


static std::map<int64_t, engine::Module*> getModuleMap() {
	std::map<int64_t, engine::Module*> modules;
	for (int64_t id : APP->engine->getModuleIds()) {
		engine::Module* m = APP->engine->getModule(id);
		if (m)
			modules[id] = m;
	}
	return modules;
}


static json_t* dispatch(int connId, const std::string& cmd, json_t* reqJ) {
	if (cmd == "hello") {
		json_t* rJ = json_object();
		json_object_set_new(rJ, "app", json_string(APP_NAME.c_str()));
		json_object_set_new(rJ, "version", json_string(APP_VERSION.c_str()));
		json_object_set_new(rJ, "api", json_integer(API_VERSION));
		json_object_set_new(rJ, "sampleRate", json_real(APP->engine->getSampleRate()));
		json_object_set_new(rJ, "patch", json_string(APP->patch->path.c_str()));
		json_object_set_new(rJ, "headless", json_boolean(settings::headless));
		return rJ;
	}

	if (cmd == "listModules") {
		json_t* modulesJ = json_array();
		if (json_object_get(reqJ, "moduleId")) {
			json_array_append_new(modulesJ, moduleJson(findModule(getInt(reqJ, "moduleId"))));
		}
		else {
			for (engine::Module* m : getModulesInRackOrder())
				json_array_append_new(modulesJ, moduleJson(m));
		}
		return modulesJ;
	}

	if (cmd == "getParam") {
		engine::Module* m = findModule(getInt(reqJ, "moduleId"));
		int paramId = getInt(reqJ, "paramId");
		findParam(m, paramId);
		return paramJson(m, paramId, findModuleWidget(m->id));
	}

	if (cmd == "setParam") {
		engine::Module* m = findModule(getInt(reqJ, "moduleId"));
		engine::ParamQuantity* pq = findParam(m, getInt(reqJ, "paramId"));
		json_t* valueJ = json_object_get(reqJ, "value");
		json_t* scaledJ = json_object_get(reqJ, "scaled");
		if (json_is_number(valueJ))
			pq->setValue(json_number_value(valueJ));
		else if (json_is_number(scaledJ))
			pq->setScaledValue(json_number_value(scaledJ));
		else
			throw Exception("setParam needs \"value\" or \"scaled\"");
		json_t* rJ = json_object();
		json_object_set_new(rJ, "value", jsonNumber(pq->getValue()));
		json_object_set_new(rJ, "display", json_string(pq->getDisplayValueString().c_str()));
		return rJ;
	}

	if (cmd == "setParams") {
		// Batch set, applied in one UI frame (used for snapshot recall)
		json_t* paramsJ = json_object_get(reqJ, "params");
		if (!json_is_array(paramsJ))
			throw Exception("setParams needs \"params\": [[moduleId, paramId, value], ...]");
		int applied = 0;
		size_t i;
		json_t* pJ;
		json_array_foreach(paramsJ, i, pJ) {
			json_t* mJ = json_array_get(pJ, 0);
			json_t* idJ = json_array_get(pJ, 1);
			json_t* vJ = json_array_get(pJ, 2);
			if (!json_is_number(mJ) || !json_is_number(idJ) || !json_is_number(vJ))
				continue;
			// Skip params whose module is gone rather than failing the whole snapshot
			engine::Module* m = APP->engine->getModule((int64_t) json_number_value(mJ));
			int paramId = (int) json_number_value(idJ);
			if (!m || paramId < 0 || paramId >= (int) m->paramQuantities.size() || !m->paramQuantities[paramId])
				continue;
			m->paramQuantities[paramId]->setValue(json_number_value(vJ));
			applied++;
		}
		json_t* rJ = json_object();
		json_object_set_new(rJ, "applied", json_integer(applied));
		return rJ;
	}

	if (cmd == "getSurface") {
		json_t* rJ = json_object();
		json_t* sJ = surfaceToJson();
		json_object_set_new(rJ, "surface", sJ ? sJ : json_null());
		json_object_set_new(rJ, "version", json_integer(getSurfaceVersion()));
		return rJ;
	}

	if (cmd == "setSurface") {
		json_t* sJ = json_object_get(reqJ, "surface");
		if (!json_is_object(sJ) && !json_is_null(sJ))
			throw Exception("setSurface needs \"surface\": {...} or null");
		surfaceFromJson(sJ);
		json_t* rJ = json_object();
		json_object_set_new(rJ, "version", json_integer(getSurfaceVersion()));
		return rJ;
	}

	if (cmd == "listPresets") {
		engine::Module* m = findModule(getInt(reqJ, "moduleId"));
		if (!m->model)
			throw Exception("Module has no model");
		json_t* rJ = json_object();
		json_object_set_new(rJ, "factory", listFilesJson(m->model->getFactoryPresetDirectory(), ".vcvm"));
		json_object_set_new(rJ, "user", listFilesJson(m->model->getUserPresetDirectory(), ".vcvm"));
		return rJ;
	}

	if (cmd == "loadPreset") {
		engine::Module* m = findModule(getInt(reqJ, "moduleId"));
		if (!m->model)
			throw Exception("Module has no model");
		std::string source = getString(reqJ, "source");
		std::string dir;
		if (source == "factory")
			dir = m->model->getFactoryPresetDirectory();
		else if (source == "user")
			dir = m->model->getUserPresetDirectory();
		else
			throw Exception("\"source\" must be \"factory\" or \"user\"");
		std::string name = getString(reqJ, "name");
		if (!isSafeRelativeName(name, ".vcvm"))
			throw Exception("Invalid preset name");
		std::string path = system::join(dir, name);
		if (!system::isFile(path))
			throw Exception("Preset not found: %s", name.c_str());

		app::ModuleWidget* mw = findModuleWidget(m->id);
		if (mw) {
			// Same as choosing the preset from the module's menu, including undo history
			mw->loadAction(path);
		}
		else {
			FILE* file = std::fopen(path.c_str(), "r");
			if (!file)
				throw Exception("Could not open preset %s", path.c_str());
			DEFER({std::fclose(file);});
			json_error_t error;
			json_t* moduleJ = json_loadf(file, 0, &error);
			if (!moduleJ)
				throw Exception("Invalid preset JSON: %s", error.text);
			DEFER({json_decref(moduleJ);});
			engine::Module::jsonStripIds(moduleJ);
			APP->engine->moduleFromJson(m, moduleJ);
		}
		return NULL;
	}

	if (cmd == "subscribe" || cmd == "unsubscribe") {
		auto it = clients.find(connId);
		if (it == clients.end())
			throw Exception("Subscriptions need a WebSocket connection");
		Client& client = it->second;
		client.subscribed = false;
		client.all = false;
		client.params.clear();
		client.last.clear();
		if (cmd == "unsubscribe")
			return NULL;

		client.subscribed = true;
		client.all = json_is_true(json_object_get(reqJ, "all"));
		json_t* paramsJ = json_object_get(reqJ, "params");
		size_t i;
		json_t* pJ;
		json_array_foreach(paramsJ, i, pJ) {
			json_t* mJ = json_array_get(pJ, 0);
			json_t* idJ = json_array_get(pJ, 1);
			if (json_is_number(mJ) && json_is_number(idJ))
				client.params.insert(ParamKey((int64_t) json_number_value(mJ), (int) json_number_value(idJ)));
		}
		// Reply with current values so the client starts in sync
		json_t* rJ = json_object();
		json_object_set_new(rJ, "changes", collectChanges(client, getModuleMap(), true));
		return rJ;
	}

	if (cmd == "listPatches") {
		std::string dir = patchesDir();
		system::createDirectories(dir);
		json_t* patchesJ = json_array();
		std::vector<std::string> entries = system::getEntries(dir, 2);
		std::sort(entries.begin(), entries.end());
		for (const std::string& entry : entries) {
			if (endsWith(entry, ".vcv") && system::isFile(entry)) {
				std::string rel = entry.substr(dir.size() + 1);
				json_array_append_new(patchesJ, json_string(rel.c_str()));
			}
		}
		json_t* rJ = json_object();
		json_object_set_new(rJ, "dir", json_string(dir.c_str()));
		json_object_set_new(rJ, "current", json_string(APP->patch->path.c_str()));
		json_object_set_new(rJ, "patches", patchesJ);
		return rJ;
	}

	if (cmd == "loadPatch") {
		// Only patches under the user patches dir, by relative name
		std::string name = getString(reqJ, "name");
		if (!isSafeRelativeName(name, ".vcv"))
			throw Exception("Invalid patch name");
		std::string path = system::join(patchesDir(), name);
		if (!system::isFile(path))
			throw Exception("Patch not found: %s", name.c_str());
		APP->patch->load(path);
		APP->patch->path = path;
		APP->history->setSaved();
		APP->patch->pushRecentPath(path);
		json_t* rJ = json_object();
		json_object_set_new(rJ, "patch", json_string(path.c_str()));
		return rJ;
	}

	if (cmd == "savePatch") {
		if (APP->patch->path.empty())
			throw Exception("The current patch has no file yet. Save it once in Rack first.");
		APP->patch->save(APP->patch->path);
		APP->history->setSaved();
		return NULL;
	}

	throw Exception("Unknown command \"%s\"", cmd.c_str());
}


static void handleMessage(const Event& e) {
	json_error_t error;
	error.text[0] = '\0';
	json_t* reqJ = json_loads(e.text.c_str(), 0, &error);
	json_t* resJ = json_object();
	DEFER({
		json_decref(resJ);
		if (reqJ)
			json_decref(reqJ);
	});

	json_t* idJ = reqJ ? json_object_get(reqJ, "id") : NULL;
	if (idJ)
		json_object_set(resJ, "id", idJ);

	bool ok = false;
	try {
		if (!json_is_object(reqJ))
			throw Exception("Request is not a JSON object: %s", error.text);
		json_t* cmdJ = json_object_get(reqJ, "cmd");
		if (!json_is_string(cmdJ))
			throw Exception("Missing \"cmd\"");
		json_t* resultJ = dispatch(e.connId, json_string_value(cmdJ), reqJ);
		json_object_set_new(resJ, "ok", json_true());
		if (resultJ)
			json_object_set_new(resJ, "result", resultJ);
		ok = true;
	}
	catch (Exception& ex) {
		json_object_set_new(resJ, "ok", json_false());
		json_object_set_new(resJ, "error", json_string(ex.what()));
	}

	// Fire-and-forget WebSocket requests (no "id") only hear back about errors
	if (e.http || idJ || !ok)
		serverSend(e.connId, dump(resJ));
}


/** Pushes module-list and param-value changes to subscribed clients. */
static void scan() {
	int version = getSurfaceVersion();
	bool surfaceChanged = (version != lastSentSurfaceVersion);
	lastSentSurfaceVersion = version;

	bool anySubscribed = false;
	for (auto& kv : clients)
		anySubscribed = anySubscribed || kv.second.subscribed;
	if (!anySubscribed)
		return;

	std::map<int64_t, engine::Module*> modules = getModuleMap();
	std::vector<int64_t> ids;
	for (auto& kv : modules)
		ids.push_back(kv.first);
	bool modulesChanged = (ids != lastModuleIds) || (APP->patch->path != lastPatchPath);
	lastModuleIds = ids;
	lastPatchPath = APP->patch->path;

	for (auto& kv : clients) {
		Client& client = kv.second;
		if (!client.subscribed)
			continue;

		if (modulesChanged) {
			// Forget values of removed modules
			for (auto it = client.last.begin(); it != client.last.end();) {
				if (!modules.count(it->first.first))
					it = client.last.erase(it);
				else
					++it;
			}
			json_t* evJ = json_object();
			json_object_set_new(evJ, "event", json_string("modules"));
			json_object_set_new(evJ, "patch", json_string(APP->patch->path.c_str()));
			serverSend(kv.first, dump(evJ));
			json_decref(evJ);
		}

		if (surfaceChanged) {
			json_t* evJ = json_object();
			json_object_set_new(evJ, "event", json_string("surface"));
			json_object_set_new(evJ, "version", json_integer(version));
			serverSend(kv.first, dump(evJ));
			json_decref(evJ);
		}

		json_t* changesJ = collectChanges(client, modules, false);
		if (json_array_size(changesJ) > 0) {
			json_t* evJ = json_object();
			json_object_set_new(evJ, "event", json_string("params"));
			json_object_set_new(evJ, "changes", changesJ);
			serverSend(kv.first, dump(evJ));
			json_decref(evJ);
		}
		else {
			json_decref(changesJ);
		}
	}
}


void init(bool ownPump) {
	const char* portEnv = std::getenv("RACK_REMOTE_PORT");
	int port = portEnv ? std::atoi(portEnv) : 8580;
	if (port <= 0) {
		INFO("Remote control disabled (RACK_REMOTE_PORT=%s)", portEnv);
		return;
	}
	const char* hostEnv = std::getenv("RACK_REMOTE_HOST");
	std::string host = hostEnv ? hostEnv : "0.0.0.0";

	if (!serverStart(host, port, asset::system("res/remote")))
		return;
	started = true;
	INFO("Remote control listening on http://%s:%d/", host.c_str(), port);

	if (ownPump) {
		pumpRunning = true;
		pumpThread = std::thread([]() {
			system::setThreadName("Remote pump");
			while (pumpRunning) {
				step();
				std::this_thread::sleep_for(std::chrono::milliseconds(5));
			}
		});
	}
}


void destroy() {
	if (!started)
		return;
	pumpRunning = false;
	if (pumpThread.joinable())
		pumpThread.join();
	serverStop();
	clients.clear();
	lastModuleIds.clear();
	lastPatchPath.clear();
	started = false;
}


void step() {
	if (!started)
		return;

	std::vector<Event> events;
	serverPoll(events);
	for (const Event& e : events) {
		switch (e.type) {
			case EVENT_OPEN:
				clients[e.connId] = Client();
				break;
			case EVENT_CLOSE:
				clients.erase(e.connId);
				break;
			case EVENT_MESSAGE:
				handleMessage(e);
				break;
		}
	}

	double now = system::getTime();
	if (now - lastScanTime >= SCAN_PERIOD) {
		lastScanTime = now;
		scan();
	}
}


} // namespace remote
} // namespace rack
