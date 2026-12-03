import {int, UUID} from "@opendaw/lib-std"
import {Harmony, MidiKeys, PPQN} from "@opendaw/lib-dsp"
import {AudioContentFactory, EffectFactories, Project} from "@opendaw/studio-core"
import {
    AudioUnitBoxAdapter,
    InstrumentFactories,
    NoteEventBoxAdapter,
    NoteRegionBoxAdapter,
    PlayfieldPads,
    TrackBoxAdapter,
    TrackType
} from "@opendaw/studio-adapters"
import {PlayfieldDeviceBox, ReverbDeviceBox, RevampDeviceBox, TrackBox} from "@opendaw/studio-boxes"
import {StudioService} from "@/service/StudioService"
import {TimelineDragAndDrop} from "@/ui/timeline/tracks/audio-unit/TimelineDragAndDrop"
import {AnyDragData} from "@/ui/AnyDragData"
import {OpenSampleAPI} from "@/opendaw-api"
import {SampleTags} from "@/opendaw-api/SampleTags"

// Our fork (Racket): the room screen's view of the song. Everything here reads or edits the real project,
// so the full studio (Pro) and everyone in the room see the same thing.

export const Step: int = PPQN.SemiQuaver           // 240, a 16th
export const StepsPerBar: int = 16

export type Kind = "drums" | "synth" | "audio" | "other"

export const unitsOf = (project: Project): ReadonlyArray<AudioUnitBoxAdapter> =>
    project.rootBoxAdapter.audioUnits.adapters().filter(unit => !unit.isOutput)

export const unitId = (unit: AudioUnitBoxAdapter): string => UUID.toString(unit.box.address.uuid)

export const instrumentKey = (unit: AudioUnitBoxAdapter): string | null =>
    unit.input.adapter().mapOr(input => input.type === "instrument" ? (InstrumentFactories.keyOfBox(input.box) ?? null) : null, null)

export const kindOf = (unit: AudioUnitBoxAdapter): Kind => {
    const key = instrumentKey(unit)
    if (key === "Playfield") {return "drums"}
    if (key === "Tape") {return "audio"}
    if (noteTrackOf(unit) !== null) {return "synth"}
    return "other"
}

export const noteTrackOf = (unit: AudioUnitBoxAdapter): TrackBoxAdapter | null =>
    unit.tracks.values().find(track => track.type === TrackType.Notes) ?? null

export const playfieldOf = (unit: AudioUnitBoxAdapter): PlayfieldDeviceBox | null =>
    unit.input.adapter().mapOr(input => input.box instanceof PlayfieldDeviceBox ? input.box : null, null)

// all regions on the unit's note and audio tracks
export const regionsOf = (unit: AudioUnitBoxAdapter) => unit.tracks.values()
    .filter(track => track.type !== TrackType.Value)
    .flatMap(track => track.regions.collection.asArray())

// the note region to edit: the one under the playhead, else the first
export const editRegionOf = (unit: AudioUnitBoxAdapter, position: number): NoteRegionBoxAdapter | null => {
    const track = noteTrackOf(unit)
    if (track === null) {return null}
    const regions = track.regions.collection.asArray().filter(region => region.isNoteRegion()) as Array<NoteRegionBoxAdapter>
    return regions.find(region => region.position <= position && position < region.complete) ?? regions[0] ?? null
}

export const notesOf = (region: NoteRegionBoxAdapter): ReadonlyArray<NoteEventBoxAdapter> =>
    region.optCollection.mapOr(collection => collection.events.asArray(), [])

export const barsInLoop = (region: NoteRegionBoxAdapter): int =>
    Math.max(1, Math.min(4, Math.round(region.loopDuration / PPQN.Bar)))

export const noteAt = (region: NoteRegionBoxAdapter, pitch: int, position: number): NoteEventBoxAdapter | null =>
    notesOf(region).find(note => note.pitch === pitch && note.position >= position && note.position < position + Step) ?? null

export const toggleStep = (project: Project, region: NoteRegionBoxAdapter, pitch: int, position: number): void => {
    const existing = noteAt(region, pitch, position)
    project.editing.modify(() => {
        if (existing !== null) {
            existing.box.delete()
        } else {
            project.api.createNoteEvent({owner: region.box, position, duration: Step, pitch, velocity: 0.85})
        }
    })
}

const DrumNames: Record<int, string> = {
    35: "Kick 2", 36: "Kick", 37: "Rim", 38: "Snare", 39: "Clap", 40: "Snare 2", 41: "Low tom", 42: "Hat",
    43: "Tom", 44: "Pedal hat", 45: "Mid tom", 46: "Open hat", 47: "Tom 2", 48: "High tom", 49: "Crash", 51: "Ride",
    56: "Cowbell", 70: "Shaker"
}

export const noteName = (pitch: int): string => `${MidiKeys.Names.English[pitch % 12]}${Math.floor(pitch / 12) - 1}`

export type Row = { pitch: int, label: string }

// step-grid rows: drum pads, or the song's scale over an octave (plus any notes already outside it)
export const rowsOf = (project: Project, unit: AudioUnitBoxAdapter, region: NoteRegionBoxAdapter | null): ReadonlyArray<Row> => {
    const playfield = playfieldOf(unit)
    if (playfield !== null) {
        const notes = new Set(PlayfieldPads.padsOf(playfield).map(pad => pad.index.getValue()))
        if (region !== null) {notesOf(region).forEach(note => notes.add(note.pitch))}
        return [...notes].sort((a, b) => a - b).map(pitch => ({pitch, label: DrumNames[pitch] ?? noteName(pitch)}))
    }
    const key = project.timelineBoxAdapter.keyTrack.keyAt(0)
    const low = /bass/i.test(unit.label)
    const base = (low ? 36 : 60) + key.root
    const pitches = new Set<int>()
    for (let semitone = 0; semitone <= 12; semitone++) {
        if (((key.bits >> (semitone % 12)) & 1) === 1) {pitches.add(base + semitone)}
    }
    if (region !== null) {notesOf(region).forEach(note => pitches.add(note.pitch))}
    return [...pitches].sort((a, b) => b - a).map(pitch => ({pitch, label: noteName(pitch)}))
}

export const keyLabel = (project: Project): string => {
    const key = project.timelineBoxAdapter.keyTrack.keyAt(0)
    return Harmony.keyName(key).replace("Major", "major").replace("Minor", "minor")
}

// ---- new tracks ----

const pickKit = async (): Promise<InstrumentFactories.PlayfieldAttachment> => {
    const [samples, tags] = await Promise.all([OpenSampleAPI.get().all(), SampleTags.load()])
    const choose = (kit: string, test: (name: string, cat: string) => boolean) => samples.find(sample => {
        const tag = tags.get(sample.uuid)
        return tag?.kit === kit && tag.type !== "loop" && test(sample.name.toLowerCase(), tag.cat ?? "")
    })
    const kitOf = (kit: string) => [
        {note: 36, sample: choose(kit, (_, c) => c === "Kicks")},
        {note: 39, sample: choose(kit, n => n.includes("clap")) ?? choose(kit, (_, c) => c === "Snares & claps")},
        {note: 42, sample: choose(kit, (n, c) => c === "Hats & cymbals" && !n.includes("open") && !n.includes("cym"))},
        {note: 46, sample: choose(kit, (n, c) => c === "Hats & cymbals" && n.includes("open"))}
    ]
    const kit = ["TR-909", "TR-808", "LinnDrum"].map(kitOf).find(pads => pads.every(pad => pad.sample !== undefined))
        ?? kitOf("TR-808")
    return kit.filter(pad => pad.sample !== undefined).map(({note, sample}) => ({
        note, uuid: UUID.parse(sample!.uuid), name: sample!.name, durationInSeconds: sample!.duration, exclude: note === 42 || note === 46
    }))
}

const addPattern = (project: Project, trackBox: Parameters<Project["api"]["createNoteRegion"]>[0]["trackBox"],
                    name: string, position: number, bars: int) => project.api.createNoteRegion({
    trackBox, position, duration: bars * PPQN.Bar, loopDuration: PPQN.Bar, name
})

export const addDrums = async (project: Project, position: number): Promise<void> => {
    const attachment = await pickKit()
    project.editing.modify(() => {
        const {trackBox} = project.api.createInstrument(InstrumentFactories.Playfield, {name: "Drums", attachment})
        addPattern(project, trackBox, "Drums", position, 8)
    })
}

export const addSynth = (project: Project, name: string, position: number): void => {
    project.editing.modify(() => {
        const {trackBox} = project.api.createInstrument(InstrumentFactories.Vaporisateur, {name})
        addPattern(project, trackBox, name, position, 8)
    })
}

// a one-bar repeating pattern on a note track that has none yet
export const startPattern = (project: Project, unit: AudioUnitBoxAdapter, position: number): void => {
    const track = noteTrackOf(unit)
    if (track === null) {return}
    const bar = Math.floor(position / PPQN.Bar) * PPQN.Bar
    project.editing.modify(() => {addPattern(project, track.box, unit.label, bar, 8)})
}

// ---- Tone and Space ----
// Tone is a low-pass on a Revamp EQ labelled "Tone", Space a reverb labelled "Space", both on the track's own
// effect chain, so Pro shows (and can tweak) the same devices. 100 Tone and 0 Space switch the device off.

const ToneLabel = "Tone"
const SpaceLabel = "Space"
const ToneLow = 200, ToneRange = 100            // 200 Hz at 0, 20 kHz at 100

const effectBoxesOf = (unit: AudioUnitBoxAdapter) =>
    unit.audioEffects.mapOr(collection => collection.adapters().map(adapter => adapter.box), [])

const toneBoxOf = (unit: AudioUnitBoxAdapter): RevampDeviceBox | null =>
    effectBoxesOf(unit).find((box): box is RevampDeviceBox =>
        box instanceof RevampDeviceBox && box.label.getValue() === ToneLabel) ?? null

const spaceBoxOf = (unit: AudioUnitBoxAdapter): ReverbDeviceBox | null =>
    effectBoxesOf(unit).find((box): box is ReverbDeviceBox =>
        box instanceof ReverbDeviceBox && box.label.getValue() === SpaceLabel) ?? null

export const toneOf = (unit: AudioUnitBoxAdapter): int => {
    const box = toneBoxOf(unit)
    if (box === null || !box.enabled.getValue() || !box.lowPass.enabled.getValue()) {return 100}
    const value = Math.log(box.lowPass.frequency.getValue() / ToneLow) / Math.log(ToneRange) * 100
    return Math.max(0, Math.min(100, Math.round(value)))
}

export const spaceOf = (unit: AudioUnitBoxAdapter): int => {
    const box = spaceBoxOf(unit)
    if (box === null || !box.enabled.getValue()) {return 0}
    const gain = Math.pow(10, box.wet.getValue() / 20)
    return Math.max(0, Math.min(100, Math.round(gain / 0.8 * 100)))
}

export const setTone = (project: Project, unit: AudioUnitBoxAdapter, value: number): void => {
    project.editing.modify(() => {
        let box = toneBoxOf(unit)
        if (box === null) {
            if (value >= 100) {return}
            box = project.api.insertEffect(unit.box.audioEffects, EffectFactories.Revamp) as RevampDeviceBox
            box.label.setValue(ToneLabel)
            box.highPass.enabled.setValue(false)
            box.lowPass.order.setValue(2)
        }
        box.enabled.setValue(true)
        box.lowPass.enabled.setValue(value < 100)
        box.lowPass.frequency.setValue(ToneLow * Math.pow(ToneRange, Math.max(0, Math.min(100, value)) / 100))
    })
}

export const setSpace = (project: Project, unit: AudioUnitBoxAdapter, value: number): void => {
    project.editing.modify(() => {
        let box = spaceBoxOf(unit)
        if (box === null) {
            if (value <= 0) {return}
            box = project.api.insertEffect(unit.box.audioEffects, EffectFactories.Reverb) as ReverbDeviceBox
            box.label.setValue(SpaceLabel)
            box.decay.setValue(0.6)
            box.dry.setValue(0)
        }
        box.enabled.setValue(value > 0)
        if (value > 0) {box.wet.setValue(20 * Math.log10(0.8 * Math.min(100, value) / 100))}
    })
}

// ---- sounds dropped on the arrangement ----
// On a loop track: the sound goes on that track at the bar. Anywhere else: a new track at the bar.
// Loops play at the song's tempo and move to its key, the same as New track in the sounds drawer.

const audioTrackOf = (unit: AudioUnitBoxAdapter): TrackBoxAdapter | null =>
    unit.tracks.values().find(track => track.type === TrackType.Audio) ?? null

export const isSampleDrag = (data: AnyDragData): boolean => data.type === "sample" || data.type === "file"

export const dropSounds = async (service: StudioService, project: Project, data: AnyDragData,
                                 target: AudioUnitBoxAdapter | null, position: number,
                                 transposeFor: (uuid: string) => Promise<number>): Promise<void> => {
    const resolved = await TimelineDragAndDrop.resolveSamples(service, data)
    if (resolved.length === 0 || service.project !== project) {return}
    const transposes = await Promise.all(resolved.map(({sample, type}) =>
        type === "sample" && sample.bpm > 0 ? transposeFor(sample.uuid).catch(() => 0) : Promise.resolve(0)))
    const onto = target !== null && target.box.isAttached() && kindOf(target) === "audio" ? audioTrackOf(target) : null
    const {editing, boxGraph, api} = project
    editing.modify(() => resolved.forEach(({sample, type, audioFileBoxFactory}, index) => {
        let targetTrack: TrackBox
        if (index === 0 && onto !== null) {
            targetTrack = onto.box
        } else {
            const {trackBox, instrumentBox} = api.createInstrument(InstrumentFactories.Tape)
            instrumentBox.label.setValue(sample.name)
            targetTrack = trackBox
        }
        const audioFileBox = audioFileBoxFactory()
        const at = Math.max(0, position)
        if (type === "file" || sample.bpm === 0) {
            AudioContentFactory.createNotStretchedRegion({boxGraph, targetTrack, audioFileBox, sample, position: at})
        } else {
            AudioContentFactory.createSignalsmithRegion({boxGraph, targetTrack, audioFileBox, sample, position: at,
                transpose: transposes[index]})
        }
    }))
}
