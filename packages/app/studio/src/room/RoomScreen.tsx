import css from "./RoomScreen.sass?inline"
import {isDefined, Lifecycle, Nullable, RuntimeNotifier, Terminator} from "@opendaw/lib-std"
import {createElement} from "@opendaw/lib-jsx"
import {deferNextFrame, Html} from "@opendaw/lib-dom"
import {PPQN} from "@opendaw/lib-dsp"
import {AudioUnitBoxAdapter} from "@opendaw/studio-adapters"
import {Project} from "@opendaw/studio-core"
import {StudioService} from "@/service/StudioService"
import {RoomAwareness} from "@/service/RoomAwareness"
import {RacketView} from "@/ui/header/ViewSwitch"
import {SoundsBrowser, transposeFor} from "@/ui/browse/SoundsBrowser"
import {DragAndDrop} from "@/ui/DragAndDrop"
import {AnyDragData} from "@/ui/AnyDragData"
import {AiActivity, AiMode, RoomControls} from "@/room/RoomControls"
import {
    addDrums, addSynth, barsInLoop, dropSounds, editRegionOf, isSampleDrag, keyLabel, kindOf, noteAt, notesOf,
    regionsOf, rowsOf, setSpace, setTone, spaceOf, startPattern, Step, StepsPerBar, toggleStep, toneOf, unitId, unitsOf
} from "@/room/RoomSong"
import {ChatMessage} from "@/chat/ChatMessage"
import {AgentConnectDialog} from "@/script/AgentConnectDialog"

// Our fork (Racket): the room screen, Simple view. Design: TOWPATH/music-studio/room (approved by Dave 3 Dec 2026).
// It covers the whole window while a song is open in Simple view; Pro shows openDAW's full studio underneath.

const className = Html.adoptStyleSheet(css, "RoomScreen")

// the small room card is for Pro; the room screen has the same controls built in
const roomChrome = new CSSStyleSheet()
roomChrome.replaceSync(`body.racket-room-on [data-racket-panel], body.racket-room-on [class^="ChatOverlay"] {display: none !important}
body.racket-listen-only [data-edit-only] {display: none !important}`)
document.adoptedStyleSheets = [...document.adoptedStyleSheets, roomChrome]

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] => {
    const element = document.createElement(tag)
    if (cls) {element.className = cls}
    if (text !== undefined) {element.textContent = text}
    return element
}

// a guest in a listen-only room: the studio's own editing shortcuts are kept away (Space still plays)
const listenOnly = (): boolean => document.body.classList.contains("racket-listen-only")
window.addEventListener("keydown", event => {
    if (!listenOnly()) {return}
    const target = event.target
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {return}
    if (event.code === "Space" && !event.ctrlKey && !event.metaKey && !event.altKey) {return}
    event.stopImmediatePropagation()
}, {capture: true})

const Lane = 64
const Ruler = 28
const ModeLabels: Record<AiMode, string> = {on: "on", ask: "asks first", off: "off"}

type Person = { clientId: number, name: string, color: string, self: boolean, track: Nullable<string> }

export const RoomScreen = ({lifecycle, service}: { lifecycle: Lifecycle, service: StudioService }) => {
    const root: HTMLElement = <div className={className}/>
    root.style.display = "none"
    // keep typing in the chat and number boxes away from the studio's keyboard shortcuts
    root.addEventListener("keydown", event => {
        const target = event.target
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {event.stopPropagation()}
    })
    const projectLife = lifecycle.own(new Terminator())
    let current: Nullable<Project> = null

    const show = () => {
        const visible = current !== null && RacketView.mode.getValue() === "simple"
            && service.layout.screen.getValue() !== "dashboard"
        root.style.display = visible ? "" : "none"
        document.body.classList.toggle("racket-room-on", visible)
    }
    lifecycle.own(RacketView.mode.subscribe(show))
    lifecycle.own(service.layout.screen.subscribe(show))
    lifecycle.own(service.projectProfileService.catchupAndSubscribe(optProfile => {
        projectLife.terminate()
        current = optProfile.mapOr(profile => profile.project, null)
        root.replaceChildren()
        if (current !== null) {build(projectLife, service, current, root)}
        show()
    }))
    lifecycle.own({terminate: () => document.body.classList.remove("racket-room-on", "racket-listen-only")})
    return root
}

const build = (life: Terminator, service: StudioService, project: Project, root: HTMLElement) => {
    const {engine} = service
    const awareness = (): Nullable<RoomAwareness> => service.roomAwareness.getValue()
    let selected: Nullable<string> = null
    let bar = 0                  // which bar of the pattern the grid shows
    let drawer = false
    // a track you add (here or from the sounds drawer) becomes the one you're editing
    let selectNewest = false
    let lastCount = -1
    let dropAt: Nullable<{ lane: number, bar: number }> = null
    let endHandled = false
    life.own({terminate: () => document.body.classList.remove("racket-listen-only")})
    // false only for a guest while the host has set the room to listen only
    const canEdit = (): boolean => awareness() === null || (RoomControls.current?.canEdit ?? true)

    // ---------- top bar ----------
    const back = el("button", "back mono", "← Rooms")
    back.onclick = () => service.switchScreen("dashboard")
    const title = el("h1")
    const spec = el("button", "spec mono")
    spec.title = "Change the tempo"
    const play = el("button", "play")
    play.setAttribute("aria-label", "Play")
    const pos = el("span", "pos mono")
    const loopInfo = el("span", "loopinfo mono")
    const people = el("span", "people mono")
    const share = el("button", "tbtn mono", "Copy link")
    const roomBtn = el("button", "tbtn mono", "Room")
    // bring your own Claude: the same connection as Racket menu > Connect Agent in Pro
    const claudeBtn = el("button", "tbtn mono")
    const agent = service.agentConnection
    const showClaude = () => {
        const state = agent.state.getValue()
        claudeBtn.textContent = state === "connected" ? "Claude connected" : state === "waiting" ? "Claude connecting" : "Connect Claude"
        claudeBtn.title = state === "off" ? "Let your own Claude work in this song" : "Click to disconnect your Claude"
    }
    claudeBtn.onclick = () => agent.state.getValue() === "off" ? AgentConnectDialog.show(agent) : agent.disconnect()
    life.own(agent.state.catchupAndSubscribe(showClaude))
    const simple = el("button", "", "Simple")
    const pro = el("button", "", "Pro")
    simple.setAttribute("aria-pressed", "true")
    pro.onclick = () => {if (canEdit()) {RacketView.mode.setValue("pro")}}
    const mode = el("div", "mode mono")
    mode.append(simple, pro)
    const right = el("div", "right")
    right.append(people, claudeBtn, share, roomBtn, mode)
    const rtitle = el("div", "rtitle")
    rtitle.append(title, spec)
    const transport = el("div", "transport")
    transport.append(play, pos, loopInfo)
    const top = el("header", "top")
    top.append(back, rtitle, transport, right)

    play.onclick = () => engine.isPlaying.getValue() ? engine.stop() : engine.play()
    spec.onclick = () => {
        const input = el("input", "bpm mono")
        input.type = "number"
        input.min = "40"
        input.max = "240"
        input.value = String(Math.round(project.timelineBox.bpm.getValue()))
        spec.replaceWith(input)
        input.focus()
        input.select()
        const done = (apply: boolean) => {
            if (apply) {
                const value = Number(input.value)
                if (Number.isFinite(value) && value >= 30) {project.editing.modify(() => project.api.setBpm(value))}
            }
            input.replaceWith(spec)
            render()
        }
        input.onkeydown = event => {
            if (event.key === "Enter") {done(true)}
            if (event.key === "Escape") {done(false)}
        }
        input.onblur = () => done(true)
    }
    share.onclick = async () => {
        const name = awareness()?.roomName
        if (!name) {return}
        try {
            await navigator.clipboard.writeText(`${location.origin}/join/${name}`)
            share.textContent = "Link copied"
        } catch (_) {
            share.textContent = `${location.origin}/join/${name}`
        }
        window.setTimeout(() => share.textContent = "Copy link", 2500)
    }

    // ---------- room menu ----------
    const menu = el("div", "menu mono")
    menu.hidden = true
    roomBtn.onclick = event => {
        event.stopPropagation()
        menu.hidden = !menu.hidden
        renderMenu()
    }
    const closeMenu = (event: MouseEvent) => {if (!menu.contains(event.target as Node)) {menu.hidden = true}}
    document.addEventListener("click", closeMenu)
    life.own({terminate: () => document.removeEventListener("click", closeMenu)})
    const renderMenu = () => {
        const controls = RoomControls.current
        menu.replaceChildren()
        if (controls === null) {return}
        const item = (label: string, value: string, onclick: Nullable<() => void>) => {
            const button = el("button", "item")
            button.append(el("span", "", label), el("span", "", value))
            if (onclick === null) {button.disabled = true} else {button.onclick = () => {onclick(); renderMenu()}}
            menu.appendChild(button)
        }
        menu.appendChild(el("p", "", controls.isHost ? "You're the host" : `${controls.host || "Nobody"} is the host`))
        const host = controls.isHost
        item("Lock the room", controls.locked ? "on" : "off", host ? () => controls.setLocked(!controls.locked) : null)
        const next: Record<AiMode, AiMode> = {on: "ask", ask: "off", off: "on"}
        item("Claudes in this room", ModeLabels[controls.aiMode], host ? () => controls.setAiMode(next[controls.aiMode]) : null)
        item("Guests can", controls.guestsListen ? "only listen" : "edit",
            host ? () => controls.setGuestsListen(!controls.guestsListen) : null)
        if (!host && !controls.hostIsHere) {
            menu.appendChild(el("hr"))
            item("Take over as host", "", () => controls.takeOverAsHost())
        }
        if (host) {
            menu.appendChild(el("hr"))
            item("End the room", "", () => {
                menu.hidden = true
                endRoom(controls)
            })
        }
        menu.appendChild(el("p", "hint", [controls.locked ? "New people have to ask, and the host lets them in."
            : "Anyone with the link can join.", controls.guestsListen ? "Only the host changes the song." : ""]
            .filter(Boolean).join(" ")))
    }

    const endRoom = async (controls: RoomControls) => {
        const approved = await RuntimeNotifier.approve({
            headline: "End the room?",
            message: "Everyone goes back to the rooms page and the room closes. Save the song first (Pro, Save) if you want to keep it.",
            approveText: "End the room",
            cancelText: "Keep it going"
        })
        if (approved && RoomControls.current === controls) {controls.endRoom()}
    }
    // when the host ends the room, everyone leaves it: the project closes (it asks first if there are unsaved changes)
    const leaveEndedRoom = (by: string, isHost: boolean) => {
        if (endHandled) {return}
        endHandled = true
        RuntimeNotifier.notify({message: isHost ? "You ended the room." : `${by} ended the room.`, icon: "Info"})
        // if they choose to keep the song open (to save it), it stays open; the room connection is gone either way
        service.closeProject().catch(console.warn)
    }

    // ---------- arrangement ----------
    const heads = el("div", "heads")
    const canvas = el("canvas", "tl")
    const tlwrap = el("div", "tlwrap")
    tlwrap.appendChild(canvas)
    const arr = el("section", "arr")
    arr.append(heads, tlwrap)
    const editor = el("section", "editor")
    const main = el("main")
    main.append(arr, editor)

    // ---------- sounds drawer ----------
    const drawerEl = el("aside", "drawer")
    const drawerHead = el("div", "dhead mono")
    const drawerClose = el("button", "", "Close")
    drawerClose.onclick = () => {
        drawer = false
        drawerEl.hidden = true
    }
    const drawerNote = el("span", "", "Sounds. Drag one onto the arrangement, or New track.")
    drawerHead.append(drawerNote, drawerClose)
    const drawerLife = life.own(new Terminator())
    drawerEl.append(drawerHead, <SoundsBrowser lifecycle={drawerLife} service={service}/>)
    drawerEl.hidden = true
    const openDrawer = () => {
        selectNewest = true
        drawer = true
        drawerEl.hidden = false
    }

    // ---------- chat ----------
    const chat = el("aside", "chat")
    const chatHead = el("h2", "", "Chat ")
    chatHead.appendChild(el("span", "mono", "this room"))
    const who = el("div", "who mono")
    const msgs = el("ol", "msgs")
    const live = el("div", "live")
    const say = el("form", "say")
    const sayInput = el("input")
    sayInput.placeholder = "Say something"
    sayInput.setAttribute("aria-label", "Message")
    sayInput.autocomplete = "off"
    say.appendChild(sayInput)
    chat.append(chatHead, who, msgs, live, say)
    say.onsubmit = event => {
        event.preventDefault()
        const text = sayInput.value.trim()
        if (text.length === 0) {return}
        service.chatService.ifSome(chatService => chatService.sendMessage(text))
        sayInput.value = ""
    }
    const addMessage = (message: ChatMessage) => {
        const li = el("li")
        const name = el("span", "n", message.name)
        name.style.color = message.color || ""
        li.append(name, document.createTextNode(message.text))
        msgs.appendChild(li)
        msgs.scrollTop = msgs.scrollHeight
    }

    const body = el("div", "body")
    body.append(drawerEl, main, chat)
    root.append(top, body, menu)

    // ---------- data ----------
    const peopleNow = (): ReadonlyArray<Person> => {
        const room = awareness()
        if (room === null) {return []}
        const list: Array<Person> = []
        room.awareness.getStates().forEach((state, clientId) => {
            const user = state?.user
            if (isDefined(user)) {
                list.push({clientId, name: user.name, color: user.color, self: clientId === room.clientID,
                    track: typeof state.racketTrack === "string" ? state.racketTrack : null})
            }
        })
        return list
    }
    const select = (id: string) => {
        selected = id
        bar = 0
        awareness()?.awareness.setLocalStateField("racketTrack", id)
        render()
    }

    // ---------- render ----------
    const renderTop = (inRoom: boolean) => {
        const controls = RoomControls.current
        title.textContent = inRoom ? awareness()!.roomName : (service.profile.meta.name || "Your song")
        spec.textContent = `${Math.round(project.timelineBox.bpm.getValue())} BPM · ${keyLabel(project)}`
        const {enabled, from, to} = project.timelineBox.loopArea
        loopInfo.textContent = enabled.getValue()
            ? `looping bars ${Math.floor(from.getValue() / PPQN.Bar) + 1} to ${Math.ceil(to.getValue() / PPQN.Bar)}` : ""
        const list = peopleNow()
        people.replaceChildren(...list.flatMap((person, index) => {
            const b = el("b", "", person.self ? "you" : person.name)
            const parts: Array<Node> = [b]
            if (controls !== null && person.clientId === controls.hostId) {parts.push(document.createTextNode(" (host)"))}
            if (index < list.length - 1) {parts.push(document.createTextNode(" · "))}
            return parts
        }))
        share.hidden = !inRoom
        roomBtn.hidden = !inRoom
        people.hidden = !inRoom
    }

    const renderHeads = (units: ReadonlyArray<AudioUnitBoxAdapter>, others: ReadonlyArray<Person>) => {
        const ruler = el("div", "ruler-head mono", "tracks")
        const nodes: Array<Node> = [ruler]
        units.forEach(unit => {
            const id = unitId(unit)
            const head = el("div", "th" + (id === selected ? " sel" : ""))
            head.tabIndex = 0
            head.setAttribute("role", "button")
            head.setAttribute("aria-label", `Edit ${unit.label}`)
            const name = el("span", "tn", unit.label || "Track")
            const ms = el("span", "ms mono")
            const mute = el("button", "", "M")
            const solo = el("button", "", "S")
            mute.setAttribute("aria-pressed", String(unit.box.mute.getValue()))
            solo.setAttribute("aria-pressed", String(unit.box.solo.getValue()))
            mute.setAttribute("aria-label", `Mute ${unit.label}`)
            solo.setAttribute("aria-label", `Solo ${unit.label}`)
            mute.disabled = !canEdit()
            solo.disabled = !canEdit()
            mute.onclick = event => {
                event.stopPropagation()
                project.editing.modify(() => unit.box.mute.setValue(!unit.box.mute.getValue()))
            }
            solo.onclick = event => {
                event.stopPropagation()
                project.editing.modify(() => unit.box.solo.setValue(!unit.box.solo.getValue()))
            }
            ms.append(mute, solo)
            const on = others.filter(person => person.track === id).map(person => person.name)
            const sub = el("span", "sub mono")
            if (on.length > 0) {
                sub.append(el("b", "", on.join(", ")), document.createTextNode(on.length > 1 ? " are on this" : " is on this"))
            } else {
                const kind = kindOf(unit)
                sub.textContent = regionsOf(unit).length === 0 ? "empty"
                    : kind === "drums" ? "drums" : kind === "audio" ? "loop" : kind === "synth" ? "notes" : ""
            }
            const proSub = el("span", "sub mono pro-only", unit.input.adapter().mapOr(input => input.box.name.replace(/DeviceBox$/, ""), ""))
            head.append(name, ms, sub, proSub)
            head.onclick = () => select(id)
            head.onkeydown = event => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault()
                    select(id)
                }
            }
            nodes.push(head)
        })
        const add = el("div", "addrow mono")
        const label = el("span", "", "+ Add")
        const drums = el("button", "", "Drums")
        const bass = el("button", "", "Bass")
        const keys = el("button", "", "Keys")
        const sound = el("button", "", "A sound")
        const at = () => project.timelineBox.loopArea.enabled.getValue() ? project.timelineBox.loopArea.from.getValue() : 0
        drums.onclick = () => (selectNewest = true, addDrums(project, Math.floor(at() / PPQN.Bar) * PPQN.Bar).catch(console.warn))
        bass.onclick = () => {
            selectNewest = true
            addSynth(project, "Bass", Math.floor(at() / PPQN.Bar) * PPQN.Bar)
        }
        keys.onclick = () => {
            selectNewest = true
            addSynth(project, "Keys", Math.floor(at() / PPQN.Bar) * PPQN.Bar)
        }
        sound.onclick = () => openDrawer()
        add.append(label, drums, bass, keys, sound)
        if (canEdit()) {
            nodes.push(add)
        } else {
            nodes.push(el("div", "addrow mono listening", "You're listening. The host has set guests to listen only."))
        }
        heads.replaceChildren(...nodes)
        canvas.style.height = `${Ruler + (units.length + 1) * Lane}px`
    }

    const renderEditor = (units: ReadonlyArray<AudioUnitBoxAdapter>) => {
        const unit = units.find(u => unitId(u) === selected)
        if (unit === undefined) {
            const box = el("div", "empty")
            box.append(el("p", "", !canEdit() ? "No tracks yet. The host is starting the song."
                : units.length === 0
                    ? "No tracks yet. Add drums, a bass or keys on the left, or drag a sound from the library onto the arrangement."
                    : "Pick a track on the left to edit it."))
            if (canEdit()) {
                const row = el("div", "row")
                const pick = el("button", "btn solid mono", "Pick a sound")
                pick.onclick = openDrawer
                row.appendChild(pick)
                box.appendChild(row)
            }
            editor.replaceChildren(box)
            return
        }
        const kind = kindOf(unit)
        const region = editRegionOf(unit, engine.position.getValue())
        const head = el("div", "ehead")
        head.appendChild(el("h2", "", unit.label || "Track"))
        const sounds = el("button", "tbtn mono", "Sounds")
        sounds.onclick = openDrawer
        if (region !== null) {
            const bars = barsInLoop(region)
            const from = Math.floor(region.position / PPQN.Bar) + 1
            const to = Math.ceil(region.complete / PPQN.Bar)
            head.appendChild(el("span", "mono", `bars ${from} to ${to}, ${bars === 1 ? "one bar" : `${bars} bars`} repeating`))
            if (bars > 1) {
                const tabs = el("span", "tabs mono")
                for (let index = 0; index < bars; index++) {
                    const tab = el("button", index === bar ? "on" : "", `bar ${index + 1}`)
                    tab.onclick = () => {
                        bar = index
                        render()
                    }
                    tabs.appendChild(tab)
                }
                head.appendChild(tabs)
            }
        } else {
            head.appendChild(el("span", "mono", kind === "audio" ? "a loop from the library" : "empty"))
        }
        head.appendChild(sounds)
        const chain = el("div", "chain mono pro-only")
        chain.appendChild(el("span", "", unit.input.adapter().mapOr(input => input.box.name.replace(/DeviceBox$/, ""), "")))
        chain.appendChild(el("i", "", "→ more in Pro"))

        const ebody = el("div", "ebody")
        if (region !== null) {
            const rows = rowsOf(project, unit, region)
            const grid = el("div", "grid" + (rows.length > 6 ? " small" : ""))
            const offset = bar * PPQN.Bar
            const nowStep = engine.isPlaying.getValue()
                ? Math.floor(((engine.position.getValue() - region.position) % region.loopDuration) / Step) - bar * StepsPerBar : -1
            rows.forEach(row => {
                grid.appendChild(el("div", "rl mono", row.label))
                for (let step = 0; step < StepsPerBar; step++) {
                    const position = offset + step * Step
                    const cell = el("button", "cell" + (step % 4 === 0 && step > 0 ? " beat" : "")
                        + (noteAt(region, row.pitch, position) !== null ? " on" : "") + (step === nowStep ? " now" : ""))
                    cell.setAttribute("aria-label", `${row.label}, step ${step + 1}`)
                    cell.disabled = !canEdit()
                    cell.onclick = () => toggleStep(project, region, row.pitch, position)
                    grid.appendChild(cell)
                }
            })
            ebody.appendChild(grid)
        } else if (kind === "audio") {
            const note = el("div", "empty")
            note.append(el("p", "", `${regionsOf(unit)[0]?.label || "This loop"} plays from the library. Drag another sound onto this track to add it, or open Pro to cut and stretch it.`))
            ebody.appendChild(note)
        } else {
            const note = el("div", "empty")
            note.appendChild(el("p", "", "Nothing on this track yet."))
            const row = el("div", "row")
            row.hidden = !canEdit()
            const start = el("button", "btn solid mono", "Start a pattern")
            start.onclick = () => startPattern(project, unit, project.timelineBox.loopArea.enabled.getValue()
                ? project.timelineBox.loopArea.from.getValue() : 0)
            const pick = el("button", "btn line mono", "Pick a sound")
            pick.onclick = openDrawer
            row.append(start, pick)
            note.appendChild(row)
            ebody.appendChild(note)
        }
        const ctrl = el("div", "ctrl mono")
        const volume = el("label")
        const slider = el("input")
        slider.type = "range"
        slider.min = "0"
        slider.max = "1"
        slider.step = "0.01"
        slider.value = String(AudioUnitBoxAdapter.VolumeMapper.x(unit.box.volume.getValue()))
        const out = el("output", "", `${Math.round(unit.box.volume.getValue())} dB`)
        slider.oninput = () => out.textContent = `${Math.round(AudioUnitBoxAdapter.VolumeMapper.y(Number(slider.value)))} dB`
        slider.onchange = () => project.editing.modify(() =>
            unit.box.volume.setValue(AudioUnitBoxAdapter.VolumeMapper.y(Number(slider.value))))
        volume.append(document.createTextNode("Volume"), slider, out)
        const pan = el("label")
        const panSlider = el("input")
        panSlider.type = "range"
        panSlider.min = "-1"
        panSlider.max = "1"
        panSlider.step = "0.05"
        panSlider.value = String(unit.box.panning.getValue())
        const panOut = el("output", "", panText(unit.box.panning.getValue()))
        panSlider.oninput = () => panOut.textContent = panText(Number(panSlider.value))
        panSlider.onchange = () => project.editing.modify(() => unit.box.panning.setValue(Number(panSlider.value)))
        pan.append(document.createTextNode("Pan"), panSlider, panOut)
        const knob = (name: string, value: number, apply: (value: number) => void, hint: string) => {
            const label = el("label")
            label.title = hint
            const input = el("input")
            input.type = "range"
            input.min = "0"
            input.max = "100"
            input.step = "1"
            input.value = String(value)
            const output = el("output", "", String(value))
            input.oninput = () => output.textContent = input.value
            input.onchange = () => apply(Number(input.value))
            label.append(document.createTextNode(name), input, output)
            return label
        }
        const tone = knob("Tone", toneOf(unit), value => setTone(project, unit, value), "Lower is darker and softer")
        const space = knob("Space", spaceOf(unit), value => setSpace(project, unit, value), "How much room echo")
        ctrl.append(volume, pan, tone, space)
        if (!canEdit()) {ctrl.querySelectorAll("input").forEach(input => input.disabled = true)}
        ebody.appendChild(ctrl)
        editor.replaceChildren(head, chain, ebody)
    }

    const renderChat = (inRoom: boolean) => {
        chat.hidden = !inRoom
        body.classList.toggle("solo", !inRoom)
        if (!inRoom) {return}
        const controls = RoomControls.current
        const list = peopleNow()
        const nodes: Array<Node> = list.map(person => {
            const span = el("span")
            const dot = el("i")
            dot.style.background = person.color || ""
            span.append(dot, document.createTextNode(person.self ? "you" : person.name))
            if (controls !== null && person.clientId === controls.hostId) {span.appendChild(el("small", "", "host"))}
            return span
        })
        const activities: ReadonlyArray<AiActivity> = controls?.activities() ?? []
        activities.filter(activity => activity.state === "working" || activity.state === "asking").forEach(activity => {
            const span = el("span", "ai")
            span.append(el("i"), document.createTextNode(controls!.isMine(activity) ? "your Claude" : activity.who),
                el("small", "", activity.state === "working" ? "working" : "waiting"))
            const stop = el("button", "stop", "Stop")
            stop.onclick = () => controls!.stopAi(activity)
            span.appendChild(stop)
            nodes.push(span)
        })
        who.replaceChildren(...nodes)

        const items: Array<Node> = []
        if (controls !== null && controls.isHost) {
            controls.joinAsks().forEach(ask => {
                const box = el("div", "ask mono", `${ask.name} wants to join.`)
                const row = el("div", "row")
                const yes = el("button", "y", "Let in")
                const no = el("button", "no", "Not now")
                yes.onclick = () => controls.answerJoin(ask.id, true)
                no.onclick = () => controls.answerJoin(ask.id, false)
                row.append(yes, no)
                box.appendChild(row)
                items.push(box)
            })
        }
        activities.forEach(activity => {
            const mine = controls!.isMine(activity)
            const claude = mine ? "Your Claude" : activity.who
            if (activity.state === "asking") {
                const box = el("div", "ask mono", `${claude} wants to: ${activity.title}`)
                if (!mine) {
                    const row = el("div", "row")
                    const yes = el("button", "y", "Allow")
                    const no = el("button", "no", "Not now")
                    yes.onclick = () => controls!.answerAi(activity, true)
                    no.onclick = () => controls!.answerAi(activity, false)
                    row.append(yes, no)
                    box.appendChild(row)
                }
                items.push(box)
            } else if (activity.state !== "working") {
                const text = activity.state === "done" ? `${claude} finished: ${activity.title}.`
                    : activity.state === "stopped" ? `${claude} was stopped: ${activity.title}. Its changes so far are one undo.`
                        : activity.state === "undone" ? `Undone: ${claude}, ${activity.title}.`
                            : activity.state === "refused" ? `The room said no to ${claude}: ${activity.title}.`
                                : `Nobody answered ${claude}: ${activity.title}.`
                const sys = el("div", "sys mono", text)
                if (activity.state === "done" || activity.state === "stopped") {
                    const undo = el("button", "", "Undo")
                    undo.onclick = () => controls!.undoAi(activity)
                    sys.appendChild(undo)
                }
                if (isDefined(activity.note)) {sys.appendChild(el("span", "note", ` ${activity.note}`))}
                const clear = el("button", "quiet", "Clear")
                clear.onclick = () => controls!.dismissAi(activity)
                sys.appendChild(clear)
                items.push(sys)
            }
        })
        live.replaceChildren(...items)
    }

    // ---------- timeline canvas ----------
    const drawTimeline = () => {
        const units = unitsOf(project)
        const ratio = Math.min(window.devicePixelRatio || 1, 2)
        const width = canvas.clientWidth, height = canvas.clientHeight
        if (width === 0 || height === 0) {return}
        if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
            canvas.width = Math.round(width * ratio)
            canvas.height = Math.round(height * ratio)
        }
        const g = canvas.getContext("2d")!
        g.setTransform(ratio, 0, 0, ratio, 0, 0)
        g.clearRect(0, 0, width, height)
        const last = Math.max(0, ...units.flatMap(unit => regionsOf(unit).map(region => region.complete)))
        const bars = Math.min(256, Math.max(16, Math.ceil(last / PPQN.Bar) + 4))
        const barWidth = width / bars
        const x = (ppqn: number) => ppqn / PPQN.Bar * barWidth
        g.font = `9px "Racket Mono", ui-monospace, monospace`
        g.textBaseline = "alphabetic"
        // loop area
        const loop = project.timelineBox.loopArea
        if (loop.enabled.getValue()) {
            g.fillStyle = "#171716"
            g.fillRect(x(loop.from.getValue()), 0, x(loop.to.getValue()) - x(loop.from.getValue()), Ruler - 1)
            g.fillStyle = "#eeece5"
            g.fillRect(x(loop.from.getValue()), Ruler - 4, x(loop.to.getValue()) - x(loop.from.getValue()), 2)
        }
        g.fillStyle = "#22221f"
        g.fillRect(0, Ruler - 1, width, 1)
        const every = bars <= 32 ? 1 : bars <= 64 ? 4 : 8
        for (let b = 0; b < bars; b++) {
            const left = Math.round(b * barWidth)
            g.fillStyle = b % 4 === 0 ? "#2a2a26" : "#1b1b19"
            g.fillRect(left, Ruler, 1, height - Ruler)
            if (b % every === 0) {
                g.fillStyle = "#83827b"
                g.fillText(String(b + 1), left + 3, 17)
            }
        }
        const position = engine.position.getValue()
        units.forEach((unit, index) => {
            const y = Ruler + index * Lane
            const sel = unitId(unit) === selected
            g.fillStyle = sel ? "#121211" : "#0b0b0a"
            g.fillRect(0, y, width, Lane - 1)
            g.fillStyle = "#22221f"
            g.fillRect(0, y + Lane - 1, width, 1)
            const muted = unit.box.mute.getValue()
            regionsOf(unit).forEach(region => {
                const left = x(region.position) + 1, w = Math.max(2, x(region.complete) - x(region.position) - 2)
                const active = engine.isPlaying.getValue() && position >= region.position && position < region.complete
                g.fillStyle = active ? "#2a2a27" : sel ? "#222220" : "#1c1c1a"
                g.fillRect(left, y + 4, w, Lane - 9)
                g.fillStyle = muted ? "#55544f" : active ? "#eeece5" : "#83827b"
                if (region.isNoteRegion()) {
                    const notes = notesOf(region as never)
                    if (notes.length === 0) {return}
                    const pitches = notes.map(note => note.pitch)
                    const low = Math.min(...pitches), high = Math.max(...pitches)
                    const loopLength = Math.max(Step, (region as unknown as { loopDuration: number }).loopDuration)
                    for (let start = region.position; start < region.complete; start += loopLength) {
                        notes.forEach(note => {
                            const at = start + note.position
                            if (at >= region.complete) {return}
                            const ny = high === low ? 0.5 : 1 - (note.pitch - low) / (high - low)
                            g.fillRect(x(at) + 1, y + 8 + ny * (Lane - 22), Math.max(1.5, x(note.duration) - 1), 2)
                        })
                    }
                } else {
                    g.save()
                    g.beginPath()
                    g.rect(left, y + 4, w, Lane - 9)
                    g.clip()
                    g.fillText(region.label || "loop", left + 5, y + 20)
                    g.restore()
                }
            })
        })
        // where a dragged sound will land
        if (dropAt !== null) {
            const lane = Math.min(dropAt.lane, units.length)
            const y = Ruler + lane * Lane
            g.fillStyle = "rgba(255, 59, 47, 0.16)"
            g.fillRect(x(dropAt.bar * PPQN.Bar), y + 2, Math.max(barWidth * 2, 24), Lane - 5)
            g.fillStyle = "#ff3b2f"
            g.fillRect(x(dropAt.bar * PPQN.Bar), y + 2, 2, Lane - 5)
            g.fillText(lane >= units.length ? "new track" : `bar ${dropAt.bar + 1}`, x(dropAt.bar * PPQN.Bar) + 6, y + 16)
        }
        // other people's tags on the track they're on
        peopleNow().filter(person => !person.self && person.track !== null).forEach(person => {
            const index = units.findIndex(unit => unitId(unit) === person.track)
            if (index < 0) {return}
            const label = person.name
            const w = g.measureText(label).width + 10
            const y = Ruler + index * Lane + Lane - 20
            g.fillStyle = person.color || "#eeece5"
            g.fillRect(width - w - 6, y, w, 14)
            g.fillStyle = "#0b0b0a"
            g.fillText(label, width - w - 1, y + 10)
        })
        g.fillStyle = "#ff3b2f"
        g.fillRect(Math.round(x(position)), 0, 2, height)
        const [nominator] = project.timelineBoxAdapter.signature
        const beat = Math.floor((position % PPQN.Bar) / (PPQN.Bar / nominator)) + 1
        pos.textContent = `${Math.floor(position / PPQN.Bar) + 1}.${beat}`
        play.classList.toggle("on", engine.isPlaying.getValue())
        play.setAttribute("aria-label", engine.isPlaying.getValue() ? "Stop" : "Play")
    }
    canvas.onclick = event => {
        const rect = canvas.getBoundingClientRect()
        const units = unitsOf(project)
        const last = Math.max(0, ...units.flatMap(unit => regionsOf(unit).map(region => region.complete)))
        const bars = Math.min(256, Math.max(16, Math.ceil(last / PPQN.Bar) + 4))
        const ppqn = (event.clientX - rect.left) / rect.width * bars * PPQN.Bar
        if (event.clientY - rect.top < Ruler) {
            engine.setPosition(Math.floor(ppqn / PPQN.Bar) * PPQN.Bar)
            return
        }
        const index = Math.floor((event.clientY - rect.top - Ruler) / Lane)
        if (index >= 0 && index < units.length) {select(unitId(units[index]))}
    }

    const barsShown = () => {
        const last = Math.max(0, ...unitsOf(project).flatMap(unit => regionsOf(unit).map(region => region.complete)))
        return Math.min(256, Math.max(16, Math.ceil(last / PPQN.Bar) + 4))
    }
    const dropPoint = (event: DragEvent) => {
        const rect = canvas.getBoundingClientRect()
        const lane = Math.max(0, Math.floor((event.clientY - rect.top - Ruler) / Lane))
        const bar = Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * barsShown()))
        return {lane, bar}
    }
    life.own(DragAndDrop.installTarget(tlwrap, {
        drag: (event: DragEvent, data: AnyDragData): boolean => {
            if (!isSampleDrag(data) || !canEdit()) {return false}
            const point = dropPoint(event)
            if (dropAt?.lane !== point.lane || dropAt?.bar !== point.bar) {
                dropAt = point
                drawTimeline()
            }
            return true
        },
        drop: (event: DragEvent, data: AnyDragData) => {
            const {lane, bar} = dropPoint(event)
            dropAt = null
            const units = unitsOf(project)
            const target = lane < units.length ? units[lane] : null
            if (target === null || kindOf(target) !== "audio") {selectNewest = true}
            dropSounds(service, project, data, target, bar * PPQN.Bar, uuid => transposeFor(service, uuid))
                .catch(console.warn)
            drawTimeline()
        },
        enter: () => {},
        leave: () => {
            dropAt = null
            drawTimeline()
        }
    }))

    const render = () => {
        const units = unitsOf(project)
        if (selectNewest && lastCount >= 0 && units.length > lastCount) {
            selectNewest = false
            selected = unitId(units[units.length - 1])
            bar = 0
            awareness()?.awareness.setLocalStateField("racketTrack", selected)
        }
        lastCount = units.length
        if (selected === null || !units.some(unit => unitId(unit) === selected)) {
            selected = units.length > 0 ? unitId(units[0]) : null
            if (selected !== null) {awareness()?.awareness.setLocalStateField("racketTrack", selected)}
        }
        const inRoom = awareness() !== null
        const controls = RoomControls.current
        if (inRoom && controls !== null) {
            const ended = controls.ended
            if (ended !== null) {leaveEndedRoom(ended, controls.isHost)}
        }
        const readOnly = !canEdit()
        document.body.classList.toggle("racket-listen-only", readOnly)
        pro.disabled = readOnly
        pro.title = readOnly ? "The host has set guests to listen only" : ""
        spec.disabled = readOnly
        drawerNote.textContent = readOnly ? "Sounds. Click one to hear it." : "Sounds. Drag one onto the arrangement, or New track."
        if (readOnly && RacketView.mode.getValue() === "pro") {RacketView.mode.setValue("simple")}
        renderTop(inRoom)
        renderHeads(units, peopleNow().filter(person => !person.self))
        renderEditor(units)
        renderChat(inRoom)
        if (!menu.hidden) {renderMenu()}
        drawTimeline()
    }

    // redraw on any song change (ours or anyone's in the room), people moving, Claude activity
    const schedule = life.own(deferNextFrame(render))
    life.own(project.boxGraph.subscribeToAllUpdates({onUpdate: () => schedule.request()}))
    life.own(service.roomAwareness.catchupAndSubscribe(owner => {
        const room = owner.getValue()
        if (room === null) {return}
        const onChange = () => schedule.request()
        room.awareness.on("change", onChange)
        life.own({terminate: () => room.awareness.off("change", onChange)})
        schedule.request()
    }))
    // RoomControls is made just before the room awareness is published
    const controlsLife = life.own(new Terminator())
    life.own(service.roomAwareness.catchupAndSubscribe(() => {
        controlsLife.terminate()
        const controls = RoomControls.current
        if (controls !== null) {controlsLife.own(controls.changed.subscribe(() => schedule.request()))}
    }))
    // playhead and the step highlight
    let lastStep = -1
    let frame = 0
    const tick = () => {
        frame = requestAnimationFrame(tick)
        if (root.style.display === "none") {return}
        drawTimeline()
        const step = Math.floor(engine.position.getValue() / Step)
        if (step !== lastStep && engine.isPlaying.getValue()) {
            lastStep = step
            const unit = unitsOf(project).find(u => unitId(u) === selected)
            const region = unit === undefined ? null : editRegionOf(unit, engine.position.getValue())
            if (region !== null) {
                const local = Math.floor(((engine.position.getValue() - region.position) % region.loopDuration) / Step) - bar * StepsPerBar
                editor.querySelectorAll(".cell").forEach((cell, index) =>
                    cell.classList.toggle("now", index % StepsPerBar === local))
            }
        }
    }
    frame = requestAnimationFrame(tick)
    life.own({terminate: () => cancelAnimationFrame(frame)})
    life.own(engine.isPlaying.subscribe(() => schedule.request()))
    window.addEventListener("resize", schedule.request)
    life.own({terminate: () => window.removeEventListener("resize", schedule.request)})
    void drawer
    const chatLife = life.own(new Terminator())
    life.own(service.chatService.catchupAndSubscribe(option => {
        chatLife.terminate()
        msgs.replaceChildren()
        option.ifSome(chatService => {
            chatService.messages().forEach(addMessage)
            chatLife.own(chatService.subscribe({onMessageAdded: addMessage}))
        })
        schedule.request()
    }))
    render()
}

const panText = (value: number): string => Math.abs(value) < 0.05 ? "C" : value < 0 ? `L${Math.round(-value * 100)}` : `R${Math.round(value * 100)}`
