#pragma once
#include <common.hpp>
#include <jansson.h>


namespace rack {
/** Remote control service.

Serves a JSON API over WebSocket (`/ws`) and plain HTTP (`POST /api`), plus the
static touch-surface web app from `res/remote/`, so a touchscreen or any browser
on the network can read and set module params and load patches.

Configured with environment variables:
- `RACK_REMOTE_PORT`: TCP port (default 8580). Set to 0 to disable.
- `RACK_REMOTE_HOST`: address to bind (default 0.0.0.0, all interfaces).

Network I/O runs on its own thread. All access to the engine, patch and scene
happens in step(), which must be called from the UI thread.
*/
namespace remote {


/** Starts the server. If `ownPump` is true (headless mode), a thread is started that calls step() periodically. */
PRIVATE void init(bool ownPump);
PRIVATE void destroy();
/** Handles pending requests and sends param change events. Call once per UI frame. */
PRIVATE void step();

/** Returns a new reference to the touch surface layout to store in the patch, or NULL if there is none. Thread safe.
Independent of init()/destroy(), so the final autosave after shutdown still includes it.
*/
PRIVATE json_t* surfaceToJson();
/** Replaces the touch surface layout with one read from a patch (NULL clears it) and notifies clients. Thread safe. */
PRIVATE void surfaceFromJson(json_t* surfaceJ);


} // namespace remote
} // namespace rack
