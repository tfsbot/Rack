// Client for Rack's remote control API (see src/remote/api.cpp).
//
// Keeps a live cache of module info and param values. Events (EventTarget):
//   "connection"  detail: true/false
//   "modules"     module list was refreshed
//   "values"      detail: Set of "moduleId:paramId" keys whose value or display changed
//   "surface"     detail: version; the stored layout was replaced by someone else

export const key = (moduleId, paramId) => moduleId + ":" + paramId;

export class Rack extends EventTarget {
	constructor() {
		super();
		this.ws = null;
		this.nextId = 1;
		this.pending = new Map();
		this.connected = false;
		this.info = null;
		this.modules = [];
		this.moduleById = new Map();
		// key -> {value, display}
		this.values = new Map();
		// Keys the user is touching right now: incoming values are ignored so the control doesn't jump back
		this.active = new Set();
		this.queued = new Map();
		// Surface versions this client wrote itself, so their echo events can be ignored
		this.ownSurfaceVersions = new Set();
	}

	connect() {
		const url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws";
		this.ws = new WebSocket(url);
		this.ws.onopen = async () => {
			try {
				this.info = await this.request("hello");
				await this.refreshModules();
				const sub = await this.request("subscribe", {all: true});
				this.applyChanges(sub.changes);
				this.connected = true;
				this.emit("connection", true);
			}
			catch (e) {
				console.error(e);
			}
		};
		this.ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data));
		this.ws.onclose = () => {
			const was = this.connected;
			this.connected = false;
			for (const p of this.pending.values()) p.reject(new Error("Disconnected from Rack"));
			this.pending.clear();
			if (was) this.emit("connection", false);
			setTimeout(() => this.connect(), 1000);
		};
	}

	emit(type, detail) {
		this.dispatchEvent(new CustomEvent(type, {detail}));
	}

	onMessage(msg) {
		if (msg.event === "params") {
			this.applyChanges(msg.changes);
		}
		else if (msg.event === "modules") {
			if (this.info) this.info.patch = msg.patch;
			this.refreshModules();
		}
		else if (msg.event === "surface") {
			if (!this.ownSurfaceVersions.delete(msg.version)) this.emit("surface", msg.version);
		}
		else if (msg.id !== undefined && this.pending.has(msg.id)) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
		}
		else if (msg.ok === false) {
			console.warn("Rack:", msg.error);
		}
	}

	request(cmd, args = {}) {
		return new Promise((resolve, reject) => {
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				reject(new Error("Not connected to Rack"));
				return;
			}
			const id = this.nextId++;
			this.pending.set(id, {resolve, reject});
			this.ws.send(JSON.stringify(Object.assign({id, cmd}, args)));
		});
	}

	/** Fire-and-forget: Rack only answers on error. */
	send(cmd, args = {}) {
		if (this.ws && this.ws.readyState === WebSocket.OPEN)
			this.ws.send(JSON.stringify(Object.assign({cmd}, args)));
	}

	async refreshModules() {
		this.modules = await this.request("listModules");
		this.moduleById = new Map(this.modules.map((m) => [m.id, m]));
		for (const m of this.modules)
			for (const p of m.params) {
				const k = key(m.id, p.id);
				if (!this.values.has(k)) this.values.set(k, {value: p.value, display: p.display});
			}
		this.emit("modules");
	}

	applyChanges(changes) {
		const changed = new Set();
		for (const [m, p, value, display] of changes) {
			const k = key(m, p);
			const v = this.values.get(k) || {};
			// While touched, keep the local value but take Rack's formatted display
			if (!this.active.has(k)) v.value = value;
			v.display = display;
			this.values.set(k, v);
			changed.add(k);
		}
		if (changed.size) this.emit("values", changed);
	}

	module(moduleId) {
		return this.moduleById.get(moduleId);
	}

	param(moduleId, paramId) {
		const m = this.moduleById.get(moduleId);
		return m ? m.params.find((p) => p.id === paramId) : undefined;
	}

	value(moduleId, paramId) {
		const v = this.values.get(key(moduleId, paramId));
		return v ? v.value : undefined;
	}

	display(moduleId, paramId) {
		const v = this.values.get(key(moduleId, paramId));
		const p = this.param(moduleId, paramId);
		return v && v.display !== undefined ? v.display + (p ? p.unit : "") : "";
	}

	/** Sets a param, coalescing rapid changes to one message per animation frame. Updates the local cache at once. */
	setParam(moduleId, paramId, value) {
		const k = key(moduleId, paramId);
		const v = this.values.get(k) || {};
		v.value = value;
		this.values.set(k, v);
		this.emit("values", new Set([k]));
		if (!this.queued.has(k))
			requestAnimationFrame(() => {
				this.send("setParam", {moduleId, paramId, value: this.queued.get(k)});
				this.queued.delete(k);
			});
		this.queued.set(k, value);
	}

	/** Sets a param right away, without coalescing (for buttons, where press and release must both arrive). */
	setParamNow(moduleId, paramId, value) {
		const k = key(moduleId, paramId);
		this.queued.delete(k);
		const v = this.values.get(k) || {};
		v.value = value;
		this.values.set(k, v);
		this.emit("values", new Set([k]));
		this.send("setParam", {moduleId, paramId, value});
	}

	async setSurface(surface) {
		const r = await this.request("setSurface", {surface});
		this.ownSurfaceVersions.add(r.version);
		return r.version;
	}
}
