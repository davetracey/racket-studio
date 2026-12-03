import {Terminable} from "@opendaw/lib-std"
import {Harmony, PPQN} from "@opendaw/lib-dsp"
import {Project} from "@opendaw/studio-core"
import {TrackType} from "@opendaw/studio-adapters"
import type {Awareness} from "y-protocols/awareness"

// Our fork: shares a small picture of the room's song through awareness, so the lobby can show
// tempo, key, where the playhead is and which bars each track plays. Bars count from 0.
export type RoomSong = {
    bpm: number
    key: string
    bar: number
    bars: number
    playing: boolean
    tracks: ReadonlyArray<{ name: string, clips: ReadonlyArray<[number, number]> }>
}

const round = (value: number) => Math.round(value * 100) / 100

export const summariseSong = (project: Project): RoomSong => {
    const {timelineBox, timelineBoxAdapter, engine, rootBoxAdapter} = project
    const [nominator, denominator] = timelineBoxAdapter.signature
    const barLength = PPQN.fromSignature(nominator, denominator)
    const position = engine.position.getValue()
    let lastBar = 0
    const tracks = rootBoxAdapter.audioUnits.adapters().filter(unit => !unit.isOutput).slice(0, 8).map(unit => {
        const clips: Array<[number, number]> = []
        unit.tracks.values()
            .filter(track => track.type !== TrackType.Value)
            .forEach(track => track.regions.collection.asArray().forEach(region => {
                const start = region.position / barLength
                const end = region.complete / barLength
                lastBar = Math.max(lastBar, end)
                if (clips.length < 64) {clips.push([round(start), round(end)])}
            }))
        return {name: unit.label.slice(0, 32), clips}
    })
    return {
        bpm: Math.round(timelineBox.bpm.getValue() * 10) / 10,
        key: Harmony.keyName(timelineBoxAdapter.keyTrack.keyAt(position)),
        bar: round(position / barLength),
        bars: Math.max(8, Math.ceil(lastBar)),
        playing: engine.isPlaying.getValue(),
        tracks
    }
}

export const publishRoomSong = (awareness: Awareness, project: Project): Terminable => {
    let last = ""
    const publish = () => {
        const summary = summariseSong(project)
        const text = JSON.stringify(summary)
        if (text === last) {return}
        last = text
        awareness.setLocalStateField("room", summary)
    }
    publish()
    const interval = setInterval(publish, 2000)
    return {terminate: () => clearInterval(interval)}
}
