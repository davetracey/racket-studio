#!/usr/bin/env node

import {WebSocketServer} from "ws"
import https from "https"
import http from "http"
import fs from "fs"
import * as number from "lib0/number"
import {setupWSConnection, ROOM_CLEANUP_DELAY_MS, docs} from "./utils.js"
import * as map from 'lib0/map'
import {randomBytes} from "crypto"
import {createAgentProxy} from "./agent-proxy.js"
import {handleAuth, matchesAuth} from "./accounts.js"

const host = process.env.HOST || "0.0.0.0"
const port = number.parseInt(process.env.PORT || "443")
const isDev = process.env.NODE_ENV === "development"

const plainHttp = process.env.PLAIN_HTTP === "1"
const certConfig = plainHttp ? null : isDev ? {
    key: fs.readFileSync("../../../certs/localhost-key.pem"),
    cert: fs.readFileSync("../../../certs/localhost.pem"),
} : {
    key: fs.readFileSync("/etc/letsencrypt/live/live.opendaw.studio/privkey.pem"),
    cert: fs.readFileSync("/etc/letsencrypt/live/live.opendaw.studio/fullchain.pem"),
}

const corsAllowedOrigins = [
    'https://opendaw.studio',
    'https://dev.opendaw.studio',
    'https://localhost:8080'
]

const agentProxy = createAgentProxy({port: number.parseInt(process.env.AGENT_PORT || "8790")})

const clip = (value, max) => typeof value === "string" ? value.slice(0, max) : ""
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null

const listRooms = () => {
    const rooms = []
    docs.forEach((doc, name) => {
        if (doc.conns.size === 0 || isEnded(doc)) {return}
        const people = []
        let song = null
        doc.awareness.getStates().forEach(state => {
            const user = state?.user
            if (user && typeof user.name === "string") {
                people.push({name: clip(user.name, 24), color: clip(user.color, 16)})
            }
            const room = state?.room
            if (song === null && room && typeof room === "object") {
                song = {
                    bpm: finite(room.bpm), key: clip(room.key, 24), bar: finite(room.bar), bars: finite(room.bars),
                    playing: room.playing === true,
                    tracks: Array.isArray(room.tracks) ? room.tracks.slice(0, 8).map(track => ({
                        name: clip(track?.name, 32),
                        clips: Array.isArray(track?.clips) ? track.clips.slice(0, 64)
                            .filter(c => Array.isArray(c) && c.length === 2).map(([a, b]) => [finite(a) ?? 0, finite(b) ?? 0]) : []
                    })) : []
                }
            }
        })
        const settings = doc.getMap("racket")
        rooms.push({name: clip(name, 64), since: doc.createdAt ?? null, people, song,
            locked: settings.get("locked") === true, host: clip(settings.get("host"), 24),
            snapshotAt: doc.snapshot?.at ?? null})
    })
    return rooms.sort((a, b) => (a.since ?? 0) - (b.since ?? 0))
}

// our fork: the host can end a room. It leaves the lobby at once, nobody new gets in, and a few seconds later
// (so everyone's studio sees "ended" and leaves by itself) the server closes what is still connected.
// Once the last connection is gone the doc is dropped as usual, so the name can be used again.
const EndedCloseMillis = 4000
const isEnded = doc => doc.getMap("racket").get("ended") === true
setInterval(() => {
    docs.forEach(doc => {
        if (!isEnded(doc) || doc.conns.size === 0) {return}
        const at = Number(doc.getMap("racket").get("endedAt")) || 0
        if (Date.now() - at < EndedCloseMillis) {return}
        doc.conns.forEach((_, conn) => {try {conn.close(4000, "The room has ended")} catch (_) {}})
    })
}, 1000).unref()

// our fork: a locked room only lets in its members (they hold a member key) and people the host let in
const isLocked = doc => doc.getMap("racket").get("locked") === true
const mayEnter = (doc, params) => {
    const key = params.get("key")
    if (key && doc.getMap("racket-members").has(key)) {return true}
    const ticket = params.get("ticket")
    const ask = ticket ? doc.getMap("racket-asks").get(ticket) : undefined
    return ask?.status === "allowed"
}
const openRoom = name => {
    const doc = docs.get(name)
    return doc && doc.conns.size > 0 ? doc : null
}
const sendJson = (res, status, body) => {
    res.writeHead(status, {"Content-Type": "application/json", "Cache-Control": "no-store"})
    res.end(JSON.stringify(body))
}
const readJson = req => new Promise(resolve => {
    let body = ""
    req.on("data", chunk => {
        body += chunk
        if (body.length > 4096) {req.destroy()}
    })
    req.on("end", () => {
        try {resolve(JSON.parse(body))} catch {resolve({})}
    })
    req.on("error", () => resolve({}))
})
// our fork: the lobby's Play button. A room member's studio uploads a recording of the song so far (Ogg Opus);
// it lives in memory with the room and goes when the room closes.
const MaxSnapshotBytes = 16 * 1024 * 1024
const handleSnapshot = async (req, res, name) => {
    const doc = openRoom(name)
    if (!doc) {return sendJson(res, 404, {error: "That room isn't on"})}
    if (req.method === "PUT") {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
            size += chunk.length
            if (size > MaxSnapshotBytes) {return sendJson(res, 413, {error: "Too big"})}
            chunks.push(chunk)
        }
        if (size === 0) {return sendJson(res, 400, {error: "Empty"})}
        doc.snapshot = {bytes: Buffer.concat(chunks), at: Date.now()}
        res.writeHead(204, {"Cache-Control": "no-store"})
        return res.end()
    }
    if (req.method !== "GET" && req.method !== "HEAD") {return sendJson(res, 405, {error: "Method not allowed"})}
    const snapshot = doc.snapshot
    if (!snapshot) {return sendJson(res, 404, {error: "Nothing to play yet"})}
    const total = snapshot.bytes.length
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "")
    if (range) {
        const start = range[1] === "" ? Math.max(0, total - Number(range[2])) : Number(range[1])
        const end = range[1] !== "" && range[2] !== "" ? Math.min(Number(range[2]), total - 1) : total - 1
        if (start > end || start >= total) {
            res.writeHead(416, {"Content-Range": `bytes */${total}`})
            return res.end()
        }
        res.writeHead(206, {"Content-Type": "audio/ogg", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
            "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": end - start + 1})
        return res.end(req.method === "HEAD" ? undefined : snapshot.bytes.subarray(start, end + 1))
    }
    res.writeHead(200, {"Content-Type": "audio/ogg", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
        "Content-Length": total})
    return res.end(req.method === "HEAD" ? undefined : snapshot.bytes)
}

const handleAsk = async (req, res, name, id) => {
    const doc = openRoom(name)
    if (!doc) {return sendJson(res, 404, {error: "That room isn't on"})}
    const asks = doc.getMap("racket-asks")
    if (req.method === "GET" && id) {
        const ask = asks.get(id)
        return ask ? sendJson(res, 200, {status: ask.status}) : sendJson(res, 404, {error: "Unknown request"})
    }
    if (req.method !== "POST" || id) {return sendJson(res, 405, {error: "Method not allowed"})}
    if (!isLocked(doc)) {return sendJson(res, 200, {open: true})}
    let waiting = 0
    asks.forEach(ask => {if (ask?.status === "waiting") {waiting++}})
    if (waiting >= 20) {return sendJson(res, 429, {error: "Too many people are waiting"})}
    const body = await readJson(req)
    const newId = randomBytes(12).toString("base64url")
    doc.transact(() => asks.set(newId, {name: clip(body?.name, 24) || "Someone", at: Date.now(), status: "waiting"}))
    return sendJson(res, 200, {id: newId})
}

const handler = (req, res) => {
    // our fork: invite-only accounts (nginx asks /auth/check before every page and room connection)
    if (matchesAuth(req)) {
        handleAuth(req, res).catch(error => {
            console.error("auth error", error)
            if (!res.headersSent) {res.writeHead(500)}
            res.end()
        })
        return
    }
    if (agentProxy.matches(req)) {
        agentProxy.handleRequest(req, res)
        return
    }
    // our fork: the lobby lists the rooms that are on, who is in them and what they share about their song
    if (req.method === "GET" && (req.url === "/rooms" || req.url?.startsWith("/rooms?"))) {
        res.writeHead(200, {"Content-Type": "application/json", "Cache-Control": "no-store"})
        res.end(JSON.stringify({rooms: listRooms()}))
        return
    }
    const snapshotMatch = (req.url || "").match(/^\/rooms\/([^/?]+)\/snapshot(?:\?.*)?$/)
    if (snapshotMatch) {
        handleSnapshot(req, res, decodeURIComponent(snapshotMatch[1])).catch(() => sendJson(res, 500, {error: "failed"}))
        return
    }
    const askMatch = (req.url || "").match(/^\/rooms\/([^/?]+)\/ask(?:\/([A-Za-z0-9_-]+))?$/)
    if (askMatch) {
        handleAsk(req, res, decodeURIComponent(askMatch[1]), askMatch[2]).catch(() => sendJson(res, 500, {error: "failed"}))
        return
    }
    const origin = req.headers.origin
    if (origin && corsAllowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin)
    }
    res.writeHead(200, {"Content-Type": "text/plain"})
    res.end("okay")
}
const server = plainHttp ? http.createServer(handler) : https.createServer(certConfig, handler)

// Yjs sync WebSocket server
const wss = new WebSocketServer({noServer: true})
wss.on("connection", setupWSConnection)

// WebRTC signaling server
const signalingWss = new WebSocketServer({noServer: true})

// Track rooms and peers for signaling
const rooms = new Map()
const roomCleanupTimers = new Map()

const scheduleSignalingCleanup = (topic) => {
    console.log(`Signaling topic '${topic}' is empty, scheduling cleanup in ${ROOM_CLEANUP_DELAY_MS / 1000}s`)
    const timer = setTimeout(() => {
        roomCleanupTimers.delete(topic)
        const subscribers = rooms.get(topic)
        if (!subscribers || subscribers.size === 0) {
            console.log(`Cleaning up signaling topic: ${topic}`)
            rooms.delete(topic)
        }
    }, ROOM_CLEANUP_DELAY_MS)
    roomCleanupTimers.set(topic, timer)
}

signalingWss.on('connection', (conn, req) => {
    console.log('WebRTC signaling connection from', req.headers.origin)

    const subscribedTopics = new Set()
    let closed = false

    conn.on('message', (data) => {
        if (closed) return

        try {
            const message = JSON.parse(data.toString())
            console.log('Signaling message received:', message.type, message.topics || message.topic)

            switch (message.type) {
                case 'subscribe': {
                    (message.topics || []).forEach(topic => {
                        if (roomCleanupTimers.has(topic)) {
                            console.log(`Cancelled signaling cleanup for topic: ${topic} (peer reconnected)`)
                            clearTimeout(roomCleanupTimers.get(topic))
                            roomCleanupTimers.delete(topic)
                        }
                        subscribedTopics.add(topic)
                        const subscribers = map.setIfUndefined(rooms, topic, () => new Set())
                        subscribers.add(conn)
                        console.log(`Peer subscribed to topic: ${topic}, total subscribers: ${subscribers.size}`)
                    })
                    break
                }

                case 'unsubscribe': {
                    (message.topics || []).forEach(topic => {
                        subscribedTopics.delete(topic)
                        const subscribers = rooms.get(topic)
                        if (subscribers) {
                            subscribers.delete(conn)
                            if (subscribers.size === 0) {
                                scheduleSignalingCleanup(topic)
                            }
                        }
                    })
                    break
                }

                case 'publish': {
                    if (message.topic) {
                        const subscribers = rooms.get(message.topic)
                        console.log(`Publishing to topic: ${message.topic}, subscribers: ${subscribers ? subscribers.size : 0}`)
                        if (subscribers) {
                            const forwardMessage = JSON.stringify(message)
                            subscribers.forEach(subscriber => {
                                if (subscriber !== conn) {
                                    try {
                                        subscriber.send(forwardMessage)
                                    } catch (e) {
                                        console.error('Error forwarding message:', e)
                                    }
                                }
                            })
                        }
                    }
                    break
                }

                case 'ping':
                    // Respond to client ping with pong
                    try {
                        conn.send(JSON.stringify({type: 'pong'}))
                    } catch (e) {
                        console.error('Error sending pong:', e)
                    }
                    break
            }
        } catch (err) {
            console.error('Signaling error:', err)
        }
    })

    conn.on('close', () => {
        console.log('Signaling connection closed')
        closed = true
        subscribedTopics.forEach(topic => {
            const subscribers = rooms.get(topic)
            if (subscribers) {
                subscribers.delete(conn)
                if (subscribers.size === 0) {
                    scheduleSignalingCleanup(topic)
                }
            }
        })
    })

    conn.on('error', (err) => {
        console.error('Signaling connection error:', err)
    })
})

server.on("upgrade", (req, socket, head) => {
    if (agentProxy.matches(req)) {
        agentProxy.handleUpgrade(req, socket, head)
        return
    }
    const url = req.url || '/'
    console.log("HTTP upgrade request from", req.headers.origin, url)

    // Route to signaling server if path starts with /signaling
    if (url.startsWith('/signaling')) {
        signalingWss.handleUpgrade(req, socket, head, ws => {
            console.log('Signaling upgrade success')
            signalingWss.emit("connection", ws, req)
        })
    } else {
        // All other paths go to Yjs sync (including room names)
        const [docName, query = ""] = url.slice(1).split("?")
        const lockedDoc = docs.get(docName)
        if (lockedDoc && isEnded(lockedDoc)) {
            console.log(`Refused '${docName}': the room has ended`)
            socket.write("HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n")
            socket.destroy()
            return
        }
        if (lockedDoc && isLocked(lockedDoc) && !mayEnter(lockedDoc, new URLSearchParams(query))) {
            console.log(`Refused '${docName}': the room is locked`)
            socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            socket.destroy()
            return
        }
        wss.handleUpgrade(req, socket, head, ws => {
            console.log('Yjs sync upgrade success')
            wss.emit("connection", ws, req)
        })
    }
})

server.listen(port, host, () => {
    console.log(`running at '${host}' on port ${port} (${isDev ? 'development' : 'production'})`)
    console.log(`- Yjs sync: wss://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`)
    console.log(`- WebRTC signaling: wss://${host === '0.0.0.0' ? 'localhost' : host}:${port}/signaling`)
})