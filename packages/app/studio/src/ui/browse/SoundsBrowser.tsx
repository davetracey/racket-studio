import css from "./SoundsBrowser.sass?inline"
import {DefaultObservableValue, Lifecycle, Terminator} from "@opendaw/lib-std"
import {createElement} from "@opendaw/lib-jsx"
import {Html} from "@opendaw/lib-dom"
import {Harmony, MidiKeys, WavFile} from "@opendaw/lib-dsp"
import {Sample} from "@opendaw/studio-adapters"
import {StudioService} from "@/service/StudioService"
import {OpenSampleAPI} from "@/opendaw-api"
import {SampleIndex, SampleIndexFolder} from "@/opendaw-api/SampleIndex"
import {SampleTag, SampleTags} from "@/opendaw-api/SampleTags"
import {SearchInput} from "@/ui/components/SearchInput"
import {DragAndDrop} from "@/ui/DragAndDrop"
import {createTapeTracks} from "@/ui/browse/SampleSelection"

const className = Html.adoptStyleSheet(css, "SoundsBrowser")

const NoteNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

// "A minor" / "C major" / "C" (a root note) -> root and mode
const parseKey = (key: string | undefined): { root: number, minor: boolean | null } | null => {
    if (key === undefined) {return null}
    const [note, mode] = key.split(" ")
    const root = NoteNames.indexOf(note)
    if (root < 0) {return null}
    return {root, minor: mode === "minor" ? true : mode === "major" ? false : null}
}

type Fit = { rate: number, songBpm: number, transpose: number, songKey: string }

// how a loop fits the open song: speed for the preview, semitones for New track
const fitToSong = (service: StudioService, tag: SampleTag): Fit | null => {
    if (tag.type !== "loop" || !tag.bpm) {return null}
    return service.optProject.match<Fit | null>({
        none: () => null,
        some: project => {
            const songBpm = project.timelineBox.bpm.getValue()
            let rate = songBpm / tag.bpm!
            while (rate > 1.45) {rate /= 2}
            while (rate < 0.7) {rate *= 2}
            const key = project.timelineBoxAdapter.keyTrack.keyAt(0)
            const songMinor = key.bits === Harmony.NaturalMinorBits
            const loopKey = parseKey(tag.key)
            let transpose = 0
            if (loopKey !== null) {
                const loopCentre = loopKey.minor === true ? (loopKey.root + 3) % 12 : loopKey.root
                const songCentre = loopKey.minor === null ? key.root : songMinor ? (key.root + 3) % 12 : key.root
                transpose = ((songCentre - loopCentre) % 12 + 12) % 12
                if (transpose > 6) {transpose -= 12}
            }
            return {rate, songBpm, transpose, songKey: `${MidiKeys.Names.English[key.root]} ${songMinor ? "minor" : "major"}`}
        }
    })
}

// semitones that move a library loop into the open song's key (0 for one-shots and loops without a key)
export const transposeFor = async (service: StudioService, uuid: string): Promise<number> => {
    const tag = (await SampleTags.load()).get(uuid)
    return tag === undefined ? 0 : fitToSong(service, tag)?.transpose ?? 0
}

// a guest in a listen-only room can browse and hear sounds, not add them
const mayAdd = (): boolean => !document.body.classList.contains("racket-listen-only")

type Sound = {
    readonly sample: Sample
    readonly path: ReadonlyArray<string>
    readonly tag: SampleTag
    readonly hay: string
}

type Construct = {
    lifecycle: Lifecycle
    service: StudioService
}

// Filters survive switching tabs and closing the panel
const state = {
    query: "",
    type: "all" as "all" | "one-shot" | "loop",
    favs: false,
    cat: null as string | null,
    kit: null as string | null,
    genre: null as string | null,
    key: null as string | null,
    bmin: null as number | null,
    bmax: null as number | null,
    sort: "library" as "library" | "name" | "bpm" | "length",
    open: false,
    selected: null as string | null
}

const PAGE = 250
const ROOTS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
const FavKey = "racket-favourite-sounds"

const readFavs = (): Set<string> => {
    try {return new Set(JSON.parse(localStorage.getItem(FavKey) ?? "[]"))} catch {return new Set()}
}
const writeFavs = (favs: Set<string>): void => {
    try {localStorage.setItem(FavKey, JSON.stringify([...favs]))} catch { /* private mode */ }
}

const shortKey = (key?: string): string => {
    if (!key) {return ""}
    const [root, mode] = key.split(" ")
    return mode === "minor" ? `${root}m` : root
}

let library: Promise<ReadonlyArray<Sound>> | null = null
const loadLibrary = (): Promise<ReadonlyArray<Sound>> => library ??= Promise.all([
    OpenSampleAPI.get().tree(),
    SampleTags.load()
]).then(([tree, tags]) => {
    const sounds: Array<Sound> = []
    const walk = (folder: SampleIndexFolder, path: ReadonlyArray<string>): void => {
        folder.samples?.forEach(entry => {
            const indexed = SampleIndex.asSample(entry)
            const tag = tags.get(indexed.uuid) ?? {}
            // loops carry their tagged tempo, so the studio can fit them to the song
            const sample: Sample = tag.type === "loop" && (tag.bpm ?? 0) > 0 && indexed.bpm === 0
                ? {...indexed, bpm: tag.bpm ?? 0} : indexed
            if (tag.silent) {return}
            const hay = [sample.name, ...path, tag.cat, tag.kit, tag.type, tag.key, ...(tag.genres ?? [])]
                .filter(Boolean).join(" ").toLowerCase()
            sounds.push({sample, path, tag, hay})
        })
        folder.folders?.forEach(child => walk(child, [...path, child.name]))
    }
    tree.folders.forEach(folder => walk(folder, [folder.name]))
    return sounds
}).catch(reason => {
    library = null
    throw reason
})

const peaksCache = new Map<string, Float32Array>()
const loadPeaks = async (uuid: string): Promise<Float32Array> => {
    const known = peaksCache.get(uuid)
    if (known) {return known}
    const response = await fetch(`${OpenSampleAPI.FileRoot}/${uuid}`, {credentials: "same-origin"})
    const audio = WavFile.decodeFloats(await response.arrayBuffer())
    const channel = audio.frames[0]
    const n = 240, step = Math.max(1, Math.floor(channel.length / n)), peaks = new Float32Array(n)
    let max = 0.0001
    for (let i = 0; i < n; i++) {
        let m = 0
        const end = Math.min(channel.length, (i + 1) * step)
        for (let k = i * step; k < end; k++) {
            const v = Math.abs(channel[k])
            if (v > m) {m = v}
        }
        peaks[i] = m
        if (m > max) {max = m}
    }
    for (let i = 0; i < n; i++) {peaks[i] /= max}
    peaksCache.set(uuid, peaks)
    return peaks
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
    const e = document.createElement(tag)
    if (cls) {e.className = cls}
    if (text !== undefined) {e.textContent = text}
    return e
}

export const SoundsBrowser = ({lifecycle, service}: Construct) => {
    const playback = service.samplePlayback
    // loops play in time with the song (pitch kept), on repeat; one-shots play once as they are
    const playSound = (s: Sound): void => {
        const fit = fitToSong(service, s.tag)
        playback.configure({rate: fit?.rate ?? 1, loop: s.tag.type === "loop"})
        playback.toggle(s.sample.uuid)
    }
    const favs = readFavs()
    const query = new DefaultObservableValue<string>(state.query)
    const rows = lifecycle.own(new Terminator())
    const previewLife = lifecycle.own(new Terminator())
    let sounds: ReadonlyArray<Sound> = []
    let shown: ReadonlyArray<Sound> = []
    let limit = PAGE

    const typeRow = el("div", "types")
    const filterBtn = el("button", "toggle", "Filters")
    const filters = el("div", "filters")
    const preview = el("div", "preview")
    const count = el("span", "count", "Loading the library…")
    const sortSel = el("select", "sort")
    const list = el("div", "list")
    const footer = el("div", "footer", "Tags are worked out automatically, so a few will be wrong.")

    ;[["library", "Library order"], ["name", "A to Z"], ["bpm", "Tempo"], ["length", "Length"]].forEach(([v, l]) => {
        const o = el("option", undefined, l)
        o.value = v
        sortSel.appendChild(o)
    })
    sortSel.value = state.sort
    sortSel.addEventListener("change", () => {
        state.sort = sortSel.value as typeof state.sort
        refresh()
    })

    // ---------- filters ----------
    const chip = (label: string, on: boolean, onClick: () => void, extra?: string): HTMLButtonElement => {
        const b = el("button", "chip" + (on ? " on" : ""))
        b.textContent = label
        if (extra) {
            const c = el("span", "n", extra)
            b.appendChild(c)
        }
        b.addEventListener("click", onClick)
        return b
    }
    const activeCount = (): number =>
        [state.cat, state.kit, state.genre, state.key, state.bmin, state.bmax].filter(v => v !== null).length
    const buildTypes = (): void => {
        typeRow.replaceChildren(
            chip("All", state.type === "all", () => {state.type = "all"; refresh()}),
            chip("One-shots", state.type === "one-shot", () => {state.type = "one-shot"; refresh()}),
            chip("Loops", state.type === "loop", () => {state.type = "loop"; refresh()}),
            chip("★", state.favs, () => {state.favs = !state.favs; refresh()}),
            filterBtn)
        const n = activeCount()
        filterBtn.textContent = n ? `Filters ${n}` : "Filters"
        filterBtn.classList.toggle("on", state.open || n > 0)
    }
    filterBtn.addEventListener("click", () => {
        state.open = !state.open
        filters.classList.toggle("open", state.open)
        buildTypes()
    })
    const countBy = (pick: (s: Sound) => ReadonlyArray<string | undefined>): Array<[string, number]> => {
        const m = new Map<string, number>()
        sounds.forEach(s => pick(s).forEach(v => {if (v) {m.set(v, (m.get(v) ?? 0) + 1)}}))
        return [...m.entries()].sort((a, b) => b[1] - a[1])
    }
    const buildFilters = (): void => {
        filters.replaceChildren()
        filters.classList.toggle("open", state.open)
        const group = (title: string): HTMLElement => {
            const g = el("div", "group")
            g.appendChild(el("h4", undefined, title))
            filters.appendChild(g)
            return g
        }
        const cats = group("Instrument")
        countBy(s => [s.tag.cat]).forEach(([c, n]) =>
            cats.appendChild(chip(c, state.cat === c, () => {state.cat = state.cat === c ? null : c; refresh()}, String(n))))
        const kitGroup = group("Drum machine")
        const kitSel = el("select", "kit")
        const none = el("option", undefined, "Any drum machine")
        none.value = ""
        kitSel.appendChild(none)
        countBy(s => [s.tag.kit]).sort((a, b) => a[0].localeCompare(b[0])).forEach(([k, n]) => {
            const o = el("option", undefined, `${k} (${n})`)
            o.value = k
            kitSel.appendChild(o)
        })
        kitSel.value = state.kit ?? ""
        kitSel.addEventListener("change", () => {state.kit = kitSel.value || null; refresh()})
        kitGroup.appendChild(kitSel)
        const genres = group("Genre")
        countBy(s => s.tag.genres ?? []).slice(0, 18).forEach(([g, n]) =>
            genres.appendChild(chip(g, state.genre === g, () => {state.genre = state.genre === g ? null : g; refresh()}, String(n))))
        const keys = group("Key")
        ROOTS.forEach(k => keys.appendChild(chip(k, state.key === k, () => {state.key = state.key === k ? null : k; refresh()})))
        const tempo = group("Tempo")
        const num = (value: number | null, placeholder: string, set: (v: number | null) => void): HTMLInputElement => {
            const i = el("input", "bpm")
            i.type = "number"
            i.placeholder = placeholder
            i.value = value === null ? "" : String(value)
            i.addEventListener("change", () => {set(i.value ? Number(i.value) : null); refresh()})
            return i
        }
        tempo.append(num(state.bmin, "70", v => state.bmin = v), el("span", "to", "to"),
            num(state.bmax, "180", v => state.bmax = v), el("span", "to", "BPM"))
        const done = el("div", "done")
        const close = el("button", "close", "Done")
        close.addEventListener("click", () => {
            state.open = false
            filters.classList.remove("open")
            buildTypes()
        })
        done.appendChild(close)
        if (activeCount() > 0) {
            const clear = el("button", "clear", "Clear filters")
            clear.addEventListener("click", () => {
                state.cat = state.kit = state.genre = state.key = null
                state.bmin = state.bmax = null
                refresh()
            })
            done.appendChild(clear)
        }
        filters.appendChild(done)
    }

    // ---------- results ----------
    const pass = (s: Sound, words: ReadonlyArray<string>): boolean => {
        const t = s.tag
        if (state.type !== "all" && t.type !== state.type) {return false}
        if (state.favs && !favs.has(s.sample.uuid)) {return false}
        if (state.cat && t.cat !== state.cat) {return false}
        if (state.kit && t.kit !== state.kit) {return false}
        if (state.genre && !(t.genres ?? []).includes(state.genre)) {return false}
        if (state.key && (t.key ?? "").split(" ")[0] !== state.key) {return false}
        if (state.bmin !== null || state.bmax !== null) {
            const b = t.bpm ?? 0
            if (!b) {return false}
            if (state.bmin !== null && b < state.bmin) {return false}
            if (state.bmax !== null && b > state.bmax) {return false}
        }
        return words.every(w => s.hay.includes(w))
    }
    const sorted = (input: Array<Sound>): Array<Sound> => {
        switch (state.sort) {
            case "name":
                return input.sort((a, b) => a.sample.name.localeCompare(b.sample.name, undefined, {numeric: true}))
            case "bpm":
                return input.sort((a, b) => (a.tag.bpm || 999) - (b.tag.bpm || 999))
            case "length":
                return input.sort((a, b) => a.sample.duration - b.sample.duration)
            default:
                return input
        }
    }
    const refresh = (resetLimit: boolean = true): void => {
        if (resetLimit) {limit = PAGE}
        buildTypes()
        buildFilters()
        const words = state.query.toLowerCase().split(/\s+/).filter(Boolean)
        shown = sorted(sounds.filter(s => pass(s, words)))
        count.textContent = `${shown.length.toLocaleString("en-GB")} ${shown.length === 1 ? "sound" : "sounds"}`
        renderRows()
    }
    const info = (s: Sound): string => {
        const t = s.tag
        const bits: Array<string> = []
        if (t.bpm) {bits.push(String(Math.round(t.bpm)))}
        if (t.key) {bits.push(shortKey(t.key))}
        const d = s.sample.duration
        bits.push(d < 0.1 ? "<0.1s" : d < 10 ? `${d.toFixed(1)}s` : `${Math.round(d)}s`)
        return bits.join(" · ")
    }
    const renderRows = (): void => {
        rows.terminate()
        list.replaceChildren()
        if (sounds.length > 0 && shown.length === 0) {
            list.appendChild(el("div", "none", "Nothing matches. Take a filter off or try other words."))
            return
        }
        shown.slice(0, limit).forEach(s => {
            const row = el("div", "row")
            if (s.sample.uuid === state.selected) {row.classList.add("sel")}
            const play = el("button", "play")
            play.setAttribute("aria-label", `Play ${s.sample.name}`)
            const text = el("div", "text")
            const name = el("span", "name", s.sample.name)
            const sub = el("span", "sub", [s.tag.type === "loop" ? "loop" : null, s.tag.cat, s.tag.kit]
                .filter(Boolean).join(" · "))
            text.append(name, sub)
            const meta = el("span", "meta", info(s))
            const star = el("button", "star" + (favs.has(s.sample.uuid) ? " on" : ""), "★")
            star.setAttribute("aria-label", `Favourite ${s.sample.name}`)
            row.append(play, text, meta, star)
            row.title = [...s.path, s.sample.name].join(" / ")
            list.appendChild(row)
            play.addEventListener("click", event => {
                event.stopPropagation()
                select(s)
                playSound(s)
            })
            row.addEventListener("click", () => {
                select(s)
                playSound(s)
            })
            row.addEventListener("dragstart", () => playback.eject())
            star.addEventListener("click", event => {
                event.stopPropagation()
                toggleFav(s)
                star.classList.toggle("on", favs.has(s.sample.uuid))
            })
            rows.ownAll(
                DragAndDrop.installSource(row, () => mayAdd() ? {type: "sample", sample: s.sample} : null),
                playback.subscribe(s.sample.uuid, event => {
                    row.classList.remove("buffering", "playing", "error", "idle")
                    row.classList.add(event.type)
                })
            )
        })
        if (shown.length > limit) {
            const more = el("button", "more", `Show ${Math.min(PAGE, shown.length - limit)} more`)
            more.addEventListener("click", () => {
                limit += PAGE
                renderRows()
            })
            list.appendChild(more)
        }
    }
    const toggleFav = (s: Sound): void => {
        if (favs.has(s.sample.uuid)) {favs.delete(s.sample.uuid)} else {favs.add(s.sample.uuid)}
        writeFavs(favs)
        if (state.selected === s.sample.uuid) {showPreview(s)}
    }

    // ---------- preview ----------
    const canvas = el("canvas", "wave")
    const drawPeaks = (peaks: Float32Array | null): void => {
        const dpr = Math.min(devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h) {return}
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(h * dpr)
        const g = canvas.getContext("2d")
        if (!g) {return}
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.clearRect(0, 0, w, h)
        g.fillStyle = "rgba(255,255,255,0.08)"
        g.fillRect(0, h / 2, w, 1)
        if (!peaks) {return}
        const bars = Math.floor(w / 2)
        g.fillStyle = getComputedStyle(canvas).color
        for (let i = 0; i < bars; i++) {
            const v = peaks[Math.floor(i / bars * peaks.length)], bh = Math.max(1, v * h * 0.94)
            g.fillRect(i * 2, (h - bh) / 2, 1, bh)
        }
    }
    const select = (s: Sound): void => {
        state.selected = s.sample.uuid
        list.querySelectorAll(".row.sel").forEach(r => r.classList.remove("sel"))
        const i = shown.indexOf(s)
        if (i >= 0 && i < limit) {list.children[i]?.classList.add("sel")}
        showPreview(s)
    }
    const showPreview = (s: Sound): void => {
        previewLife.terminate()
        preview.classList.add("open")
        const t = s.tag
        const title = el("div", "title", s.sample.name)
        const facts = [t.type === "loop" ? `loop${t.bars ? `, ${t.bars} bar${t.bars > 1 ? "s" : ""}` : ""}` : "one-shot",
            t.bpm ? `${Math.round(t.bpm)} BPM` : null, t.key ? `key ${t.key}` : null, t.cat, t.kit,
            (t.genres ?? []).join(", ") || null].filter(Boolean).join(" · ")
        const line = el("div", "facts", facts)
        const fit = fitToSong(service, t)
        const fitLine = el("div", "fit", fit === null ? "" : [
            `Plays at your song's ${Math.round(fit.songBpm)} BPM`,
            fit.transpose === 0 ? null : `New track moves it ${fit.transpose > 0 ? "up" : "down"} ${Math.abs(fit.transpose)} to ${fit.songKey}`
        ].filter(Boolean).join(". "))
        const where = el("div", "where", s.path.join(" / "))
        const actions = el("div", "actions")
        const play = el("button", "btn solid", "Play")
        const add = el("button", "btn", "New track")
        add.dataset.editOnly = ""
        const fav = el("button", "btn", favs.has(s.sample.uuid) ? "★ Favourite" : "☆ Favourite")
        actions.append(play, add, fav)
        preview.replaceChildren(title, line, fitLine, canvas, where, actions)
        play.addEventListener("click", () => {
            const f = fitToSong(service, t)
            playback.configure({rate: f?.rate ?? 1, loop: t.type === "loop"})
            playback.toggle(s.sample.uuid)
        })
        add.addEventListener("click", () => {
            createTapeTracks(service, [s.sample], [fitToSong(service, t)?.transpose ?? 0]).catch(console.warn)
        })
        fav.addEventListener("click", () => {
            toggleFav(s)
            renderRows()
        })
        previewLife.ownAll(
            DragAndDrop.installSource(canvas, () => mayAdd() ? {type: "sample", sample: s.sample} : null),
            playback.subscribe(s.sample.uuid, event => {
                play.textContent = event.type === "playing" || event.type === "buffering" ? "Stop" : "Play"
                canvas.classList.toggle("playing", event.type === "playing")
            })
        )
        drawPeaks(null)
        let alive = true
        previewLife.own({terminate: () => {alive = false}})
        loadPeaks(s.sample.uuid).then(peaks => {if (alive) {drawPeaks(peaks)}}, () => {if (alive) {drawPeaks(null)}})
    }

    lifecycle.ownAll(
        query.subscribe(owner => {
            state.query = owner.getValue()
            refresh()
        }),
        {terminate: () => playback.eject()}
    )

    const element: HTMLElement = (
        <div className={className}>
            <div className="top">
                <SearchInput lifecycle={lifecycle} model={query} placeholder="Search sounds, e.g. 808 kick"/>
            </div>
        </div>
    )
    element.querySelector(".top")?.appendChild(typeRow)
    const bar = el("div", "bar")
    bar.append(count, sortSel)
    element.append(filters, preview, bar, list, footer)
    buildTypes()

    loadLibrary().then(all => {
        sounds = all
        refresh()
        const keep = all.find(s => s.sample.uuid === state.selected)
        if (keep) {showPreview(keep)}
    }, reason => {
        count.textContent = "The library didn't load. Try reopening the panel."
        console.warn(reason)
    })
    return element
}
