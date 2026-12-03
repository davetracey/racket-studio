import css from "./Lobby.sass?inline"
import {Lifecycle} from "@opendaw/lib-std"
import {createElement} from "@opendaw/lib-jsx"
import {Html} from "@opendaw/lib-dom"
import {ProjectStorage} from "@opendaw/studio-core"
import {StudioService} from "@/service/StudioService"
import {connectRoom} from "@/service/StudioLiveRoomConnect"
import {readIdentity} from "@/service/RoomAwareness"
import type {RoomSong} from "@/service/RoomSongSummary"

// Our fork: Racket's first screen. Rooms that are on now, start a room, your songs.
// Design: TOWPATH/music-studio/lobby (direction "timelines", chosen by Dave 3 Dec 2026).

const className = Html.adoptStyleSheet(css, "Lobby")

// the lobby fills its panel edge to edge: no panel title bar
const panelChrome = new CSSStyleSheet()
panelChrome.replaceSync(`[data-panel-type="Dashboard"] > header {display: none !important}`)
document.adoptedStyleSheets = [...document.adoptedStyleSheets, panelChrome]

const loadFonts = (() => {
    let done = false
    return () => {
        if (done) {return}
        done = true
        const faces = [
            new FontFace("Racket Display", "url(/fonts/racket/anybody.woff2) format('woff2')",
                {weight: "100 900", stretch: "50% 150%"}),
            new FontFace("Racket Mono", "url(/fonts/racket/martian-mono.woff2) format('woff2')",
                {weight: "100 800", stretch: "75% 112.5%"})
        ]
        faces.forEach(face => face.load().then(loaded => document.fonts.add(loaded)).catch(() => {}))
    }
})()

type Room = {
    name: string
    since: number | null
    people: ReadonlyArray<{ name: string, color: string }>
    song: (RoomSong & { key: string }) | null
    locked?: boolean
    host?: string
    snapshotAt?: number | null
}

type Ask = { id: string, state: "waiting" | "refused" }

const RoomsUrl = "/live/rooms"
const PollMs = 4000

const listNames = (names: ReadonlyArray<string>): string =>
    names.length === 0 ? "Nobody yet"
        : names.length === 1 ? names[0]
            : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`

const onFor = (since: number | null): string => {
    if (since === null) {return ""}
    const minutes = Math.max(1, Math.round((Date.now() - since) / 60000))
    if (minutes < 60) {return `on for ${minutes}m`}
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return rest === 0 ? `on for ${hours}h` : `on for ${hours}h ${rest}m`
}

const ago = (iso: string): string => {
    const then = Date.parse(iso)
    if (!Number.isFinite(then)) {return ""}
    const days = Math.floor((Date.now() - then) / 86400000)
    if (days <= 0) {return "today"}
    if (days === 1) {return "yesterday"}
    if (days < 7) {return new Date(then).toLocaleDateString("en-GB", {weekday: "long"})}
    if (days < 14) {return "last week"}
    return new Date(then).toLocaleDateString("en-GB", {day: "numeric", month: "short"})
}

const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

type Drawn = { room: Room, canvas: HTMLCanvasElement, barEl: HTMLElement | null, polledAt: number }

// the room the lobby is playing a recording of, and its player
const player = new Audio()
player.preload = "none"
let playing: string | null = null
const playingBar = (room: Room): number | null => {
    if (playing !== room.name || player.paused || room.song === null || room.song.bpm <= 0) {return null}
    return player.currentTime * room.song.bpm / 60 / 4
}

const drawRoom = ({room, canvas, polledAt}: Drawn, colours: Record<string, string>, now: number): number => {
    const ratio = window.devicePixelRatio || 1
    const width = canvas.clientWidth, height = canvas.clientHeight
    if (width === 0 || height === 0) {return 0}
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio)
        canvas.height = Math.round(height * ratio)
    }
    const g = canvas.getContext("2d")
    if (g === null) {return 0}
    g.setTransform(ratio, 0, 0, ratio, 0, 0)
    g.clearRect(0, 0, width, height)
    const song = room.song
    const bars = song?.bars ?? 8
    const tracks = song?.tracks.length ? song.tracks : [{name: "", clips: []}]
    const top = 14, bottom = height - 4
    const laneHeight = Math.min(26, (bottom - top) / tracks.length)
    const x = (bar: number) => (bar / bars) * width
    // bar numbers and grid
    g.font = `10px "Racket Mono", ui-monospace, monospace`
    g.textBaseline = "top"
    const every = bars <= 16 ? 1 : bars <= 32 ? 4 : bars <= 64 ? 8 : 16
    for (let bar = 0; bar < bars; bar += every) {
        g.fillStyle = colours.line
        g.fillRect(Math.round(x(bar)), top, 1, laneHeight * tracks.length)
        if (bar % (every * (bars > 16 ? 1 : 4)) === 0) {
            g.fillStyle = colours.ink3
            g.fillText(String(bar + 1), x(bar) + 3, 0)
        }
    }
    // clips
    tracks.forEach((track, index) => {
        const y = top + index * laneHeight
        g.fillStyle = colours.lane
        g.fillRect(0, y + laneHeight - 1, width, 1)
        g.fillStyle = colours.clip
        track.clips.forEach(([start, end]) => {
            const left = x(start), right = x(end)
            g.fillRect(left + 1, y + 3, Math.max(2, right - left - 2), laneHeight - 6)
        })
    })
    // playhead: moves between polls at the song's tempo, wraps at the end
    const heard = playingBar(room)
    let bar = heard ?? song?.bar ?? 0
    if (heard === null && song !== null && song.playing && song.bpm > 0) {
        bar += (now - polledAt) / 1000 * song.bpm / 60 / 4
        bar = bar % bars
    }
    if (song !== null) {
        g.fillStyle = heard !== null || song.playing ? colours.live : colours.ink2
        g.fillRect(Math.round(x(bar)), top - 4, 2, laneHeight * tracks.length + 4)
    }
    return bar
}

type Construct = {
    lifecycle: Lifecycle
    service: StudioService
}

export const Lobby = ({lifecycle, service}: Construct) => {
    loadFonts()
    const identity = readIdentity()
    const roomsEl: HTMLElement = <section className="rooms" aria-label="Rooms on now"/>
    const hintEl: HTMLElement = <span className="hint mono"/>
    const songsEl: HTMLElement = <ul className="list songs mono"/>
    const peopleEl: HTMLElement = <ul className="list people mono"/>
    const peopleCountEl: HTMLElement = <span className="mono"/>
    const peopleTitle: HTMLElement = <span>In rooms now</span>
    const inviteEl: HTMLElement = <button className="invite mono" style={{display: "none"}}>Invite a friend</button>
    const meEl: HTMLElement = <span/>
    // signed-in account (null when the site runs without accounts, e.g. the local preview)
    let me: { name: string, admin: boolean } | null = null
    let friends: ReadonlyArray<{ name: string, lastSeen: number | null }> | null = null
    const lastOn = (at: number | null): string => {
        if (at === null) {return "not on yet"}
        const minutes = (Date.now() - at) / 60000
        if (minutes < 5) {return "about now"}
        if (minutes < 60 * 12) {return "last on earlier today"}
        const day = ago(new Date(at).toISOString())
        return day === "" ? "" : `last on ${day}`
    }
    let drawn: Array<Drawn> = []
    let lastKey = ""
    let latestSong: { name: string, open: () => void } | null = null

    const agoShort = (at: number): string => {
        const minutes = Math.round((Date.now() - at) / 60000)
        return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`
    }
    const togglePlay = (room: Room) => {
        if (playing === room.name) {
            player.pause()
            playing = null
        } else {
            player.src = `/live/rooms/${encodeURIComponent(room.name)}/snapshot?at=${room.snapshotAt}`
            player.currentTime = 0
            player.play().catch(() => {playing = null})
            playing = room.name
        }
        lastKey = ""
        poll()
    }
    player.onended = () => {
        playing = null
        lastKey = ""
        poll()
    }
    const startRoom = () => connectRoom(service)
    const join = (name: string) => {
        player.pause()
        playing = null
        return connectRoom(service, name)
    }
    const asks = new Map<string, Ask>()
    const askToJoin = async (room: Room) => {
        const name = me?.name || identity.name || (window.prompt("Your name, so the host knows who's asking") ?? "").trim()
        if (name.length === 0) {return}
        const response = await fetch(`/live/rooms/${encodeURIComponent(room.name)}/ask`, {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})
        }).catch(() => null)
        const body = response === null ? null : await response.json().catch(() => null)
        if (body?.open === true) {return join(room.name)}
        if (typeof body?.id !== "string") {
            hintEl.textContent = body?.error ?? "Couldn't ask to join just now."
            return
        }
        const ask: Ask = {id: body.id, state: "waiting"}
        asks.set(room.name, ask)
        lastKey = ""
        const started = Date.now()
        const check = async () => {
            if (asks.get(room.name) !== ask) {return}
            const status = await fetch(`/live/rooms/${encodeURIComponent(room.name)}/ask/${ask.id}`, {cache: "no-store"})
                .then(r => r.ok ? r.json() : null).catch(() => null)
            if (status?.status === "allowed") {
                asks.delete(room.name)
                lastKey = ""
                return connectRoom(service, room.name, ask.id)
            }
            if (status?.status === "refused" || status === null || Date.now() - started > 5 * 60_000) {
                ask.state = "refused"
                lastKey = ""
                window.setTimeout(() => {
                    if (asks.get(room.name) === ask) {
                        asks.delete(room.name)
                        lastKey = ""
                    }
                }, 8000)
                return
            }
            window.setTimeout(check, 2000)
        }
        window.setTimeout(check, 2000)
    }

    const renderRooms = (rooms: ReadonlyArray<Room>, polledAt: number) => {
        const key = JSON.stringify([rooms.map(room => [room.name, room.people, room.song?.bpm, room.song?.key,
            room.song?.bars, room.song?.tracks, room.locked, room.host, room.snapshotAt]), [...asks.entries()], friends, playing])
        if (key === lastKey) {
            drawn.forEach(entry => {
                const fresh = rooms.find(room => room.name === entry.room.name)
                if (fresh !== undefined) {
                    entry.room = fresh
                    entry.polledAt = polledAt
                }
            })
            return
        }
        lastKey = key
        roomsEl.replaceChildren()
        drawn = []
        const inRooms = rooms.reduce((sum, room) => sum + room.people.length, 0)
        hintEl.textContent = rooms.length === 0 ? "Nobody is in a room yet."
            : `${rooms.length} ${rooms.length === 1 ? "room" : "rooms"} on, ${inRooms} ${inRooms === 1 ? "person" : "people"} in.`
        peopleCountEl.textContent = inRooms === 0 ? "nobody in" : `${inRooms} in`
        if (friends !== null) {
            const roomOf = (name: string) => rooms.find(room => room.people.some(person =>
                person.name.toLowerCase() === name.toLowerCase()))
            const on = friends.filter(friend => roomOf(friend.name) !== undefined).length
            peopleTitle.textContent = "About tonight"
            peopleCountEl.textContent = on === 0 ? "nobody on" : `${on} on`
            peopleEl.replaceChildren(...friends.map(friend => {
                const room = roomOf(friend.name)
                return (
                    <li className={room === undefined ? "off" : ""}><i className={room === undefined ? "" : "in"}/>
                        <span className="fn">{friend.name}</span>
                        <span className="st">{room === undefined ? lastOn(friend.lastSeen)
                            : room.host === friend.name ? `hosting ${room.name}` : `in ${room.name}`}</span></li>
                )
            }))
        } else peopleEl.replaceChildren(...(rooms.length === 0
            ? [<li className="off"><i/><span className="fn">Nobody</span><span className="st">in a room right now</span></li>]
            : rooms.flatMap(room => room.people.map(person => (
                <li><i className="in" style={{backgroundColor: person.color || ""}}/>
                    <span className="fn">{person.name}</span><span className="st">in {room.name}</span></li>
            )))))
        if (rooms.length === 0) {
            roomsEl.classList.add("is-empty")
            roomsEl.appendChild(
                <div className="empty">
                    <div>
                        <h2>Quiet in here.</h2>
                        <p>Start a room and send the link round.{latestSong === null ? "" : ` Or pick up where you left off with ${latestSong.name}.`}</p>
                    </div>
                    <div className="acts">
                        <button className="btn join" onclick={startRoom}>Start a room</button>
                        {latestSong === null ? <span/> : (
                            <button className="btn ghost" onclick={latestSong.open}>Open {latestSong.name}</button>
                        )}
                    </div>
                </div>
            )
            return
        }
        roomsEl.classList.remove("is-empty")
        rooms.forEach(room => {
            const song = room.song
            const barEl: HTMLElement = <b className="barno">1</b>
            const canvas: HTMLCanvasElement = <canvas className="arr" aria-label={`${room.name}: the song's tracks`}/>
            roomsEl.appendChild(
                <article className="room">
                    <div className="meta">
                        <h2 className="rname">{room.name}</h2>
                        <p className="who">{listNames(room.people.map(person =>
                            person.name === room.host && room.people.length > 1 ? `${person.name} (host)` : person.name))}</p>
                        <p className="spec mono">
                            {song === null ? <span>song details show once someone opens the studio</span> : [
                                <span>{`${song.bpm} BPM`}</span>,
                                <span>{song.key}</span>,
                                <span>bar {barEl} of {String(song.bars)}</span>
                            ]}
                            <span>{onFor(room.since)}</span>
                            {room.locked ? <span>{`locked by ${room.host || "the host"}`}</span> : <span/>}
                        </p>
                    </div>
                    {canvas}
                    <div className="acts">
                        {(() => {
                            if (!room.locked) {return <button className="btn join" onclick={() => join(room.name)}>Join</button>}
                            const ask = asks.get(room.name)
                            if (ask === undefined) {
                                return <button className="btn ask" onclick={() => askToJoin(room)}>Ask to join</button>
                            }
                            return <button className="btn ask" disabled={true}>
                                {ask.state === "waiting" ? `Asked ${room.host || "the host"}` : "Not this time"}</button>
                        })()}
                        {(() => {
                            if (!room.snapshotAt) {
                                return <span className="listen mono quiet">nothing to play yet</span>
                            }
                            const isPlaying = playing === room.name
                            return <button className="listen mono" aria-pressed={String(isPlaying)}
                                           title={`The song as it was ${agoShort(room.snapshotAt)}. It updates a minute or two after people stop editing.`}
                                           onclick={() => togglePlay(room)}>
                                {isPlaying ? "Stop" : "Play"}<span className="as">{` as of ${agoShort(room.snapshotAt)}`}</span>
                            </button>
                        })()}
                    </div>
                </article>
            )
            drawn.push({room, canvas, barEl: song === null ? null : barEl, polledAt})
        })
        roomsEl.appendChild(
            <article className="room start">
                <div className="meta">
                    <h2 className="rname">Start a room</h2>
                    <p className="status">Pick a name and send the link round.</p>
                </div>
                <div className="arr"/>
                <div className="acts">
                    <button className="btn ghost" onclick={startRoom}>Start</button>
                </div>
            </article>
        )
    }

    const poll = async () => {
        try {
            const response = await fetch(RoomsUrl, {cache: "no-store"})
            if (!response.ok) {throw new Error(String(response.status))}
            const json = await response.json() as { rooms: ReadonlyArray<Room> }
            renderRooms(json.rooms ?? [], performance.now())
        } catch (_) {
            hintEl.textContent = "Can't reach the rooms right now."
        }
    }

    const loadSongs = async () => {
        const list = await ProjectStorage.listProjects().catch(() => [] as ProjectStorage.List)
        const sorted = [...list].sort((a, b) => b.meta.modified.localeCompare(a.meta.modified)).slice(0, 8)
        const open = (entry: ProjectStorage.ListEntry) => () => service.projectProfileService.load(entry.uuid, entry.meta)
        latestSong = sorted.length === 0 ? null : {name: sorted[0].meta.name || "Untitled", open: open(sorted[0])}
        songsEl.replaceChildren(...(sorted.length === 0
            ? [<li className="none"><span>No songs yet. Start a room, or make one on your own.</span></li>]
            : sorted.map(entry => (
                <li>
                    <button className="open" onclick={open(entry)}>Open</button>
                    <span className="tn">{entry.meta.name || "Untitled"}</span>
                    <span className="when">{ago(entry.meta.modified)}</span>
                </li>
            ))))
    }

    let frame = 0
    const colours: Record<string, string> = {}
    const animate = (now: number) => {
        frame = requestAnimationFrame(animate)
        if (colours.ink === undefined) {
            colours.ink = cssVar("--racket-ink") || "#eeece5"
            colours.ink2 = cssVar("--racket-ink2") || "#a9a79f"
            colours.ink3 = cssVar("--racket-ink3") || "#83827b"
            colours.line = "#22221f"
            colours.lane = "#1a1a18"
            colours.clip = "#5d5c56"
            colours.live = "#ff3b2f"
        }
        drawn.forEach(entry => {
            const bar = drawRoom(entry, colours, now)
            if (entry.barEl !== null) {entry.barEl.textContent = String(Math.floor(bar) + 1)}
        })
    }

    const element: HTMLElement = (
        <div className={className}>
            <div className="wrap">
                <header className="top">
                    <div className="mark" aria-label="Racket">Racket</div>
                    <nav className="mono" aria-label="Main">
                        <a href="#" aria-current="page" onclick={(event: Event) => event.preventDefault()}>Rooms</a>
                        <a href="#" onclick={(event: Event) => {
                            event.preventDefault()
                            service.newProject()
                        }}>Studio on your own</a>
                    </nav>
                    <div className="me mono">
                        {meEl}
                    </div>
                </header>
                <div className="bar">
                    <h2>On now</h2>
                    {hintEl}
                </div>
                {roomsEl}
                <div className="lower">
                    <section>
                        <h3>Your songs <span className="mono">saved in this browser, newest first</span></h3>
                        {songsEl}
                    </section>
                    <section>
                        <h3>{peopleTitle} {peopleCountEl}{inviteEl}</h3>
                        {peopleEl}
                    </section>
                </div>
                <footer className="mono">
                    <span>Rooms close shortly after the last person leaves. Save your song before you go.</span>
                    <span>made by Towpath Studio · built on <a href="https://opendaw.org" target="_blank">openDAW</a> · <a
                        href="https://github.com/davetracey/racket-studio" target="_blank">source</a></span>
                </footer>
            </div>
        </div>
    )

    const showMe = () => {
        if (me === null) {
            meEl.replaceChildren(identity.name.length > 0 ? <span>You're <b>{identity.name}</b></span> : <span/>)
            return
        }
        const signOut: HTMLElement = <a href="#" className="signout" onclick={async (event: Event) => {
            event.preventDefault()
            await fetch("/live/auth/logout", {method: "POST"}).catch(() => null)
            location.href = "/welcome"
        }}>Sign out</a>
        meEl.replaceChildren(<span>Signed in as <b>{me.name}</b></span>, signOut)
    }
    inviteEl.onclick = async () => {
        inviteEl.textContent = "Making a link..."
        const response = await fetch("/live/auth/invite", {method: "POST"}).catch(() => null)
        const body = response === null ? null : await response.json().catch(() => null)
        if (typeof body?.link !== "string") {
            inviteEl.textContent = body?.error ?? "Couldn't make a link"
            return
        }
        let copied = false
        try {
            await navigator.clipboard.writeText(body.link)
            copied = true
        } catch (_) {/* shown below instead */}
        inviteEl.textContent = copied ? `Link copied. It works once, for ${body.days} days.` : body.link
        window.setTimeout(() => {inviteEl.textContent = "Invite a friend"}, copied ? 6000 : 60000)
    }
    const loadAccount = async () => {
        const meResponse = await fetch("/live/auth/me", {cache: "no-store"}).catch(() => null)
        if (meResponse === null || !meResponse.ok) {
            showMe()
            return
        }
        me = await meResponse.json()
        try {localStorage.setItem("opendaw:user:name", me!.name)} catch (_) {/* private mode */}
        showMe()
        inviteEl.style.display = me!.admin ? "" : "none"
        const friendsResponse = await fetch("/live/auth/friends", {cache: "no-store"}).catch(() => null)
        if (friendsResponse !== null && friendsResponse.ok) {
            friends = (await friendsResponse.json()).friends ?? []
            lastKey = ""
        }
    }

    Promise.all([loadSongs(), loadAccount()]).finally(() => poll())
    const interval = setInterval(poll, PollMs)
    frame = requestAnimationFrame(animate)
    lifecycle.own({
        terminate: () => {
            clearInterval(interval)
            cancelAnimationFrame(frame)
            player.pause()
            playing = null
        }
    })
    return element
}
