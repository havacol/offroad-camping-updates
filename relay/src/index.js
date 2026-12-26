// Connects two copies of Offroad Camping that can't reach each other directly.
// Each game is a room with a six letter code. What one player sends goes to the other, unread.
// Nothing is stored except the host's key, which goes when the room is empty.
import { DurableObject } from "cloudflare:workers";

const CODE = /^[2-9A-HJ-NP-Z]{6}$/;
const KEY = /^[0-9a-f]{32}$/;
const BIGGEST = 256 * 1024;
export const WHY = { TAKEN: 4001, NO_GAME: 4002, FULL: 4003, REPLACED: 4004, TOO_BIG: 4005 };

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const [, room, code] = url.pathname.split("/");
		if (room !== "room" || !CODE.test(code ?? "")) return new Response("Offroad Camping relay. It works.\n");
		if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a game\n", { status: 426 });
		if (url.searchParams.has("key") && !KEY.test(url.searchParams.get("key"))) return new Response("Bad key\n", { status: 400 });
		return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
	},
};

export class Room extends DurableObject {
	async fetch(request) {
		const key = new URL(request.url).searchParams.get("key"); // only the host has one
		const [theirs, ours] = Object.values(new WebSocketPair());
		const no = (why) => {
			ours.accept();
			ours.close(why);
			return new Response(null, { status: 101, webSocket: theirs });
		};
		const host = this.one("host");
		if (key) {
			if (host) {
				if ((await this.ctx.storage.get("key")) !== key) return no(WHY.TAKEN);
				// The host's line dropped and they are back. A guest who was here starts again.
				for (const ws of this.ctx.getWebSockets()) this.end(ws, WHY.REPLACED);
			}
			await this.ctx.storage.put("key", key);
			this.ctx.acceptWebSocket(ours, ["host"]);
		} else {
			if (!host) return no(WHY.NO_GAME);
			if (this.one("guest")) return no(WHY.FULL);
			this.ctx.acceptWebSocket(ours, ["guest"]);
			host.send("came");
			ours.send("came");
		}
		return new Response(null, { status: 101, webSocket: theirs });
	}

	/** The open line of the host or the guest. */
	one(who) {
		return this.ctx.getWebSockets(who).find((ws) => ws.readyState === WebSocket.OPEN && !ws.deserializeAttachment()?.over);
	}

	end(ws, why) {
		ws.serializeAttachment({ over: true });
		try {
			ws.send(`bye ${why}`); // a close can take a while to arrive, so the game hangs up on this
			ws.close(why);
		} catch {}
	}

	other(ws) {
		return this.one(this.ctx.getTags(ws).includes("host") ? "guest" : "host");
	}

	async webSocketMessage(ws, message) {
		if (ws.deserializeAttachment()?.over) return;
		if (typeof message === "string") return;
		if (message.byteLength > BIGGEST) return this.left(ws, WHY.TOO_BIG);
		this.other(ws)?.send(message);
	}

	async webSocketClose(ws) { await this.left(ws, 1000); }
	async webSocketError(ws) { await this.left(ws, 1000); }

	async left(ws, why) {
		if (ws.deserializeAttachment()?.over) return;
		const other = this.other(ws);
		this.end(ws, why);
		if (this.ctx.getTags(ws).includes("host")) {
			if (other) this.end(other, 1000);
			await this.ctx.storage.deleteAll();
		} else other?.send("went");
	}
}
