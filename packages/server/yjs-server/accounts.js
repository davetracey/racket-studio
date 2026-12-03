// Our fork (Racket): invite-only accounts. A friend opens a one-use invite link, picks a name and password once,
// and stays signed in with a cookie. Stored in data/accounts.json: scrypt password hashes, session token hashes.
// Admin invites from the server shell: node accounts.js invite [--admin]
import {createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual} from "node:crypto"
import {existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from "node:fs"
import {promisify} from "node:util"
import {fileURLToPath} from "node:url"

const scrypt = promisify(scryptCallback)
const File = process.env.ACCOUNTS_FILE ?? "data/accounts.json"
const CookieName = "racket_session"
const SessionDays = 365
const InviteDays = 7
const SeenEveryMillis = 60_000

const hashToken = token => createHash("sha256").update(token).digest("hex")
const newToken = () => randomBytes(32).toString("base64url")
const now = () => Date.now()

const load = () => {
    if (!existsSync(File)) {return {users: {}, sessions: {}, invites: {}}}
    const data = JSON.parse(readFileSync(File, "utf8"))
    return {users: data.users ?? {}, sessions: data.sessions ?? {}, invites: data.invites ?? {}}
}
const mtimeOf = () => existsSync(File) ? statSync(File).mtimeMs : 0
let db = load()
let loadedAt = mtimeOf()
const save = () => {
    mkdirSync(File.replace(/\/[^/]+$/, ""), {recursive: true})
    writeFileSync(`${File}.tmp`, JSON.stringify(db, null, 1), {mode: 0o600})
    renameSync(`${File}.tmp`, File)
    loadedAt = mtimeOf()
}
// an invite made from the shell while the server runs: pick it up instead of overwriting it
const refresh = () => {
    if (mtimeOf() !== loadedAt) {
        db = load()
        loadedAt = mtimeOf()
    }
}

const purge = () => {
    refresh()
    const t = now()
    let changed = false
    for (const [hash, session] of Object.entries(db.sessions)) {
        if (session.expires <= t || db.users[session.user] === undefined) {
            delete db.sessions[hash]
            changed = true
        }
    }
    for (const [hash, invite] of Object.entries(db.invites)) {
        if (invite.expires <= t) {
            delete db.invites[hash]
            changed = true
        }
    }
    if (changed) {save()}
}

const nameKey = name => name.trim().toLowerCase()
const validName = name => typeof name === "string" && /^[\p{L}\p{N}][\p{L}\p{N} '._-]{0,22}$/u.test(name.trim())

export const createInvite = ({by, admin = false}) => {
    const token = newToken()
    db.invites[hashToken(token)] = {by, admin, created: now(), expires: now() + InviteDays * 86400_000}
    save()
    return token
}

const inviteFor = token => {
    if (typeof token !== "string" || token.length < 20) {return null}
    const invite = db.invites[hashToken(token)]
    return invite && invite.expires > now() ? invite : null
}

const hashPassword = async password => {
    const salt = randomBytes(16)
    const hash = await scrypt(password, salt, 64)
    return `scrypt:${salt.toString("base64")}:${hash.toString("base64")}`
}

const checkPassword = async (password, stored) => {
    const [, salt, hash] = String(stored).split(":")
    if (!salt || !hash) {return false}
    const expected = Buffer.from(hash, "base64")
    const actual = await scrypt(password, Buffer.from(salt, "base64"), expected.length)
    return timingSafeEqual(actual, expected)
}

const startSession = key => {
    const token = newToken()
    db.sessions[hashToken(token)] = {user: key, created: now(), expires: now() + SessionDays * 86400_000}
    db.users[key].lastSeen = now()
    save()
    return token
}

const cookieOf = req => {
    const header = req.headers.cookie ?? ""
    for (const part of header.split(";")) {
        const [name, ...rest] = part.trim().split("=")
        if (name === CookieName) {return rest.join("=")}
    }
    return null
}

// the signed-in user for a request, or null
export const userOf = req => {
    const token = cookieOf(req)
    if (!token) {return null}
    const session = db.sessions[hashToken(token)]
    if (!session || session.expires <= now()) {return null}
    const user = db.users[session.user]
    if (!user) {return null}
    if (now() - (user.lastSeen ?? 0) > SeenEveryMillis) {
        user.lastSeen = now()
        save()
    }
    return {key: session.user, name: user.name, admin: user.admin === true}
}

const isLocal = req => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")
const sessionCookie = (req, token, maxAgeSeconds) =>
    `${CookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isLocal(req) ? "" : "; Secure"}`

const failures = new Map()
const tooMany = ip => {
    const entry = failures.get(ip)
    return entry !== undefined && entry.count >= 10 && now() - entry.first < 15 * 60_000
}
const fail = ip => {
    const entry = failures.get(ip)
    if (entry === undefined || now() - entry.first > 15 * 60_000) {failures.set(ip, {count: 1, first: now()})} else {entry.count++}
}
const ipOf = req => String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "")

const send = (res, status, body, headers = {}) => {
    res.writeHead(status, {"Content-Type": "application/json", "Cache-Control": "no-store", ...headers})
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

export const matchesAuth = req => (req.url ?? "").startsWith("/auth/")

// GET  /auth/check            204 signed in, 401 not (for nginx auth_request)
// GET  /auth/me               {name, admin}
// GET  /auth/invite/<token>   {valid, by}
// POST /auth/register         {token, name, password}
// POST /auth/login            {name, password}
// POST /auth/logout
// POST /auth/invite           admin: {link}
// GET  /auth/friends          [{name, lastSeen}]
export const handleAuth = async (req, res) => {
    purge()
    const path = (req.url ?? "").split("?")[0]
    if (path === "/auth/check") {
        res.writeHead(userOf(req) ? 204 : 401, {"Cache-Control": "no-store"})
        return res.end()
    }
    if (path === "/auth/me" && req.method === "GET") {
        const user = userOf(req)
        return user ? send(res, 200, {name: user.name, admin: user.admin}) : send(res, 401, {error: "Not signed in"})
    }
    const inviteMatch = path.match(/^\/auth\/invite\/([A-Za-z0-9_-]+)$/)
    if (inviteMatch && req.method === "GET") {
        const invite = inviteFor(inviteMatch[1])
        return send(res, 200, invite ? {valid: true, by: invite.by} : {valid: false})
    }
    if (path === "/auth/register" && req.method === "POST") {
        const {token, name, password} = await readJson(req)
        const invite = inviteFor(token)
        if (!invite) {return send(res, 400, {error: "This invite has been used or has run out. Ask for a new one."})}
        if (!validName(name)) {return send(res, 400, {error: "Pick a name of up to 23 letters or numbers."})}
        if (typeof password !== "string" || password.length < 8) {return send(res, 400, {error: "Your password needs at least 8 characters."})}
        const key = nameKey(name)
        if (db.users[key]) {return send(res, 400, {error: "Someone already has that name. Try another."})}
        db.users[key] = {name: name.trim(), password: await hashPassword(password), admin: invite.admin === true,
            invitedBy: invite.by, created: now(), lastSeen: now()}
        delete db.invites[hashToken(token)]
        const session = startSession(key)
        return send(res, 200, {name: name.trim()}, {"Set-Cookie": sessionCookie(req, session, SessionDays * 86400)})
    }
    if (path === "/auth/login" && req.method === "POST") {
        const ip = ipOf(req)
        if (tooMany(ip)) {return send(res, 429, {error: "Too many tries. Wait a few minutes."})}
        const {name, password} = await readJson(req)
        const key = typeof name === "string" ? nameKey(name) : ""
        const user = db.users[key]
        if (!user || typeof password !== "string" || !(await checkPassword(password, user.password))) {
            fail(ip)
            return send(res, 401, {error: "That name and password don't match."})
        }
        const session = startSession(key)
        return send(res, 200, {name: user.name}, {"Set-Cookie": sessionCookie(req, session, SessionDays * 86400)})
    }
    if (path === "/auth/logout" && req.method === "POST") {
        const token = cookieOf(req)
        if (token) {
            delete db.sessions[hashToken(token)]
            save()
        }
        return send(res, 200, {}, {"Set-Cookie": sessionCookie(req, "", 0)})
    }
    if (path === "/auth/invite" && req.method === "POST") {
        const user = userOf(req)
        if (!user) {return send(res, 401, {error: "Not signed in"})}
        if (!user.admin) {return send(res, 403, {error: "Only the admin can invite for now."})}
        const token = createInvite({by: user.name})
        return send(res, 200, {link: `${isLocal(req) ? "http" : "https"}://${req.headers.host}/invite/${token}`, days: InviteDays})
    }
    if (path === "/auth/friends" && req.method === "GET") {
        if (!userOf(req)) {return send(res, 401, {error: "Not signed in"})}
        const friends = Object.values(db.users).map(user => ({name: user.name, lastSeen: user.lastSeen ?? null}))
        return send(res, 200, {friends: friends.sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))})
    }
    return send(res, 404, {error: "Not found"})
}

// command line: node accounts.js invite [--admin] [--host music.towpathstudio.com]
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "invite") {
    const admin = process.argv.includes("--admin")
    const hostIndex = process.argv.indexOf("--host")
    const host = hostIndex > 0 ? process.argv[hostIndex + 1] : "music.towpathstudio.com"
    const token = createInvite({by: "Racket", admin})
    console.log(`${host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https"}://${host}/invite/${token}`)
}
