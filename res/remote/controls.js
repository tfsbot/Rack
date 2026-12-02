// Live touch controls. Each factory returns {el, keys, update()}:
//   el      the control's element, placed in the page grid by the caller
//   keys    param keys ("moduleId:paramId") it shows, so the page can call update() when they change
//   update  redraws from the Rack value cache
import {key} from "./rack.js";

export const COLORS = ["#f0a030", "#e5534b", "#4cc38a", "#3d9df5", "#b07cf5", "#f06fb0", "#2ec4c4", "#c9ccd3"];

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const SVG = "http://www.w3.org/2000/svg";

/** Param, value range (control override or the param's own) and helpers for one target. */
function binding(rack, c, target) {
	if (!target) return null;
	const p = rack.param(target.moduleId, target.paramId);
	if (!p) return {missing: true, target};
	const lo = c.min ?? p.min;
	const hi = c.max ?? p.max;
	const span = hi - lo || 1;
	return {
		p, lo, hi, target,
		key: key(target.moduleId, target.paramId),
		get value() {
			const v = rack.value(target.moduleId, target.paramId);
			return v === undefined || v === null ? p.value : v;
		},
		get norm() { return clamp((this.value - lo) / span, 0, 1); },
		// Where the fill starts: the centre for bipolar ranges, the bottom otherwise
		origin: lo < 0 && hi > 0 ? -lo / span : 0,
		fromNorm(n) {
			const v = lo + clamp(n, 0, 1) * span;
			return p.snap ? Math.round(v) : v;
		},
		set(v) { rack.setParam(target.moduleId, target.paramId, v); },
		setNow(v) { rack.setParamNow(target.moduleId, target.paramId, v); },
		get display() { return rack.display(target.moduleId, target.paramId); },
	};
}

function frame(c, cls) {
	const el = document.createElement("div");
	el.className = "ctl " + cls;
	el.style.setProperty("--c", c.color || COLORS[0]);
	const label = document.createElement("div");
	label.className = "ctl-label";
	label.textContent = c.label || "";
	const body = document.createElement("div");
	body.className = "ctl-body";
	const value = document.createElement("div");
	value.className = "ctl-value";
	el.append(label, body, value);
	return {el, label, body, value};
}

function missingControl(c, f) {
	f.el.classList.add("missing");
	f.value.textContent = "module missing";
	return {el: f.el, keys: [], update() {}};
}

/** Keeps pointer events coming to `el` when the finger slides off it. Best effort: never blocks the action. */
function capture(el, e) {
	try {
		el.setPointerCapture(e.pointerId);
	}
	catch (err) {
		// Synthetic or already-released pointers can't be captured
	}
}

/** Drag gesture with pointer capture; one pointer per control so several controls can move at once. */
function drag(el, handlers) {
	let pointer = null;
	let lastDown = 0;
	el.addEventListener("pointerdown", (e) => {
		if (pointer !== null) return;
		e.preventDefault();
		pointer = e.pointerId;
		capture(el, e);
		const now = performance.now();
		const double = now - lastDown < 300;
		lastDown = now;
		handlers.start(e, double);
	});
	el.addEventListener("pointermove", (e) => {
		if (e.pointerId === pointer) handlers.move(e);
	});
	const end = (e) => {
		if (e.pointerId !== pointer) return;
		pointer = null;
		handlers.end(e);
	};
	el.addEventListener("pointerup", end);
	el.addEventListener("pointercancel", end);
}

/** Marks the param as touched while dragging so Rack's echoes don't fight the finger. */
function touchGuard(rack, b) {
	return {
		on() { rack.active.add(b.key); },
		off() { rack.active.delete(b.key); },
	};
}


function fader(rack, c) {
	const f = frame(c, "ctl-fader");
	const b = binding(rack, c, c.target);
	if (!b || b.missing) return missingControl(c, f);
	f.body.innerHTML = '<div class="fader-track"><div class="fader-fill"></div><div class="fader-thumb"></div></div>';
	const track = f.body.firstChild;
	const fill = track.children[0];
	const thumb = track.children[1];
	const guard = touchGuard(rack, b);
	const relative = c.mode === "relative";
	let startY = 0, startNorm = 0;

	const normAt = (e) => {
		const r = track.getBoundingClientRect();
		return 1 - (e.clientY - r.top) / r.height;
	};
	drag(f.el, {
		start(e, double) {
			guard.on();
			if (double) {
				b.set(b.p.default);
				return;
			}
			startY = e.clientY;
			startNorm = b.norm;
			if (!relative) b.set(b.fromNorm(normAt(e)));
		},
		move(e) {
			if (relative) {
				const h = track.getBoundingClientRect().height;
				b.set(b.fromNorm(startNorm + (startY - e.clientY) / h));
			}
			else {
				b.set(b.fromNorm(normAt(e)));
			}
		},
		end() { guard.off(); },
	});

	function update() {
		const n = b.norm;
		const a = Math.min(n, b.origin), z = Math.max(n, b.origin);
		fill.style.bottom = a * 100 + "%";
		fill.style.height = (z - a) * 100 + "%";
		thumb.style.bottom = n * 100 + "%";
		f.value.textContent = b.display;
	}
	update();
	return {el: f.el, keys: [b.key], update};
}


function polar(r, deg) {
	const rad = (deg * Math.PI) / 180;
	return [50 + r * Math.sin(rad), 50 - r * Math.cos(rad)];
}

function arc(r, a0, a1) {
	if (Math.abs(a1 - a0) < 0.5) return "";
	const [x0, y0] = polar(r, Math.min(a0, a1));
	const [x1, y1] = polar(r, Math.max(a0, a1));
	const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
	return `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1}`;
}

function knob(rack, c) {
	const f = frame(c, "ctl-knob");
	const b = binding(rack, c, c.target);
	if (!b || b.missing) return missingControl(c, f);
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 100 100");
	svg.innerHTML = `<path class="knob-bg" d="${arc(40, -135, 135)}"/><path class="knob-arc"/><line class="knob-pointer" x1="50" y1="50"/>`;
	f.body.appendChild(svg);
	const valueArc = svg.children[1];
	const pointer = svg.children[2];
	const guard = touchGuard(rack, b);
	let startY = 0, startNorm = 0;

	// Knobs are always relative: drag up/down, 200 px for the full range
	drag(f.el, {
		start(e, double) {
			guard.on();
			if (double) {
				b.set(b.p.default);
				return;
			}
			startY = e.clientY;
			startNorm = b.norm;
		},
		move(e) { b.set(b.fromNorm(startNorm + (startY - e.clientY) / 200)); },
		end() { guard.off(); },
	});

	function update() {
		const deg = (n) => -135 + 270 * n;
		valueArc.setAttribute("d", arc(40, deg(b.origin), deg(b.norm)));
		const [x, y] = polar(30, deg(b.norm));
		pointer.setAttribute("x2", x);
		pointer.setAttribute("y2", y);
		f.value.textContent = b.display;
	}
	update();
	return {el: f.el, keys: [b.key], update};
}


function button(rack, c, toast) {
	const f = frame(c, "ctl-button");
	const b = binding(rack, c, c.target);
	if (!b || b.missing) return missingControl(c, f);
	const mode = c.mode || "momentary";
	const on = c.onValue ?? b.hi;
	const off = c.offValue ?? b.lo;
	let pressedAt = 0;
	let releaseTimer = null;

	f.el.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		if (mode === "momentary") {
			clearTimeout(releaseTimer);
			capture(f.el, e);
			pressedAt = performance.now();
			b.setNow(on);
		}
		else if (mode === "toggle") {
			b.setNow(Math.abs(b.value - on) < Math.abs(b.value - off) ? off : on);
		}
		else if (mode === "cycle") {
			const next = Math.round(b.value) + 1;
			b.setNow(next > b.hi ? b.lo : next);
		}
	});
	const release = () => {
		if (mode !== "momentary" || !pressedAt) return;
		// Hold at least 30 ms so the engine sees the press even on a very quick tap
		const wait = Math.max(0, 30 - (performance.now() - pressedAt));
		pressedAt = 0;
		releaseTimer = setTimeout(() => b.setNow(off), wait);
	};
	f.el.addEventListener("pointerup", release);
	f.el.addEventListener("pointercancel", release);

	function update() {
		const lit = mode === "cycle" ? b.value !== b.lo : Math.abs(b.value - on) < Math.abs(b.value - off);
		f.el.classList.toggle("on", lit);
		f.value.textContent = b.display;
	}
	update();
	return {el: f.el, keys: [b.key], update};
}


function select(rack, c) {
	const f = frame(c, "ctl-select");
	const b = binding(rack, c, c.target);
	if (!b || b.missing) return missingControl(c, f);
	const options = [];
	for (let v = Math.ceil(b.lo); v <= Math.floor(b.hi) && options.length < 16; v++) {
		const opt = document.createElement("button");
		opt.textContent = (b.p.labels && b.p.labels[v - b.p.min]) || String(v);
		opt.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			b.setNow(v);
		});
		options.push([v, opt]);
		f.body.appendChild(opt);
	}
	function update() {
		const cur = Math.round(b.value);
		for (const [v, opt] of options) opt.classList.toggle("on", v === cur);
		f.value.textContent = "";
	}
	update();
	return {el: f.el, keys: [b.key], update};
}


function xy(rack, c) {
	const f = frame(c, "ctl-xy");
	const bx = binding(rack, c.x || {}, c.x && c.x.target);
	const by = binding(rack, c.y || {}, c.y && c.y.target);
	if (!bx || !by || bx.missing || by.missing) return missingControl(c, f);
	f.body.innerHTML = '<div class="xy-pad"><div class="xy-h"></div><div class="xy-v"></div><div class="xy-dot"></div></div>';
	const pad = f.body.firstChild;
	const [hLine, vLine, dot] = pad.children;
	const gx = touchGuard(rack, bx), gy = touchGuard(rack, by);

	const setFrom = (e) => {
		const r = pad.getBoundingClientRect();
		bx.set(bx.fromNorm((e.clientX - r.left) / r.width));
		by.set(by.fromNorm(1 - (e.clientY - r.top) / r.height));
	};
	drag(f.el, {
		start(e) { gx.on(); gy.on(); setFrom(e); },
		move: setFrom,
		end() { gx.off(); gy.off(); },
	});

	function update() {
		const x = bx.norm * 100, y = (1 - by.norm) * 100;
		dot.style.left = vLine.style.left = x + "%";
		dot.style.top = hLine.style.top = y + "%";
		f.value.textContent = bx.display + " · " + by.display;
	}
	update();
	return {el: f.el, keys: [bx.key, by.key], update};
}


/** A tap that runs an async action, flashing the control and reporting errors. */
function action(c, cls, subtitle, run, toast, holdMs = 0) {
	const f = frame(c, "ctl-action " + cls);
	f.value.textContent = subtitle;
	let timer = null;
	const fire = async () => {
		f.el.classList.add("fired");
		setTimeout(() => f.el.classList.remove("fired"), 250);
		try {
			await run();
		}
		catch (e) {
			toast(e.message);
		}
	};
	f.el.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		if (!holdMs) {
			fire();
			return;
		}
		capture(f.el, e);
		f.el.style.setProperty("--hold", holdMs + "ms");
		f.el.classList.add("holding");
		timer = setTimeout(() => {
			timer = null;
			f.el.classList.remove("holding");
			fire();
		}, holdMs);
	});
	const cancel = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		f.el.classList.remove("holding");
	};
	f.el.addEventListener("pointerup", cancel);
	f.el.addEventListener("pointercancel", cancel);
	return {el: f.el, keys: [], update() {}};
}


function label(rack, c) {
	const f = frame(c, "ctl-text");
	f.body.textContent = c.text || "";
	return {el: f.el, keys: [], update() {}};
}


export const TYPES = {
	fader: {name: "Fader", create: fader},
	knob: {name: "Knob", create: knob},
	button: {name: "Button", create: button},
	select: {name: "Selector", create: select},
	xy: {name: "XY pad", create: xy},
	snapshot: {name: "Snapshot", create: (rack, c, toast) =>
		action(c, "ctl-snapshot", `${(c.values || []).length} values`, () => rack.request("setParams", {params: c.values || []}), toast)},
	preset: {name: "Module preset", create: (rack, c, toast) =>
		action(c, "ctl-preset", c.name ? c.name.replace(/\.vcvm$/, "") : "no preset", () => rack.request("loadPreset", {moduleId: c.moduleId, source: c.source, name: c.name}), toast)},
	patch: {name: "Load patch", create: (rack, c, toast) =>
		action(c, "ctl-patch", "hold to load", () => rack.request("loadPatch", {name: c.name}), toast, 600)},
	label: {name: "Label", create: label},
};

export function createControl(rack, c, toast) {
	const type = TYPES[c.type] || TYPES.label;
	return type.create(rack, c, toast);
}
