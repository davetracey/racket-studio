import {Progress, Terminable} from "@opendaw/lib-std"
import {OpusEncoder, Project} from "@opendaw/studio-core"
import * as Y from "yjs"
import type {Awareness} from "y-protocols/awareness"
import {OpusMixdown} from "@/audio/OpusMixdown"
import {RoomControls} from "@/room/RoomControls"

// Our fork (Racket): a recording of the room's song so far, for the lobby's Play button. Not a live feed: one
// person's studio renders the whole song offline once the room has been quiet for a bit, and uploads the file.
// The renderer is the host, or while the host is away, whoever has the lowest client id.

const QuietMillis = 20_000
const MinGapMillis = 120_000
const MaxSeconds = 8 * 60
const SnapshotOpus: OpusEncoder.Settings = {
    numberOfChannels: 2, bitrate: 96, complexity: 5, frameDuration: 20_000, variable: true, application: "audio"
}

export const startRoomSnapshots = (doc: Y.Doc, awareness: Awareness, project: Project, roomName: string): Terminable => {
    let timer = 0
    let lastStart = 0
    let rendering = false
    let dirty = true
    let alive = true

    const amRenderer = (): boolean => {
        const controls = RoomControls.current
        if (controls === null) {return false}
        if (controls.isHost) {return true}
        if (controls.hostIsHere) {return false}
        const ids = [...awareness.getStates().entries()]
            .filter(([, state]) => state?.user !== undefined)
            .map(([id]) => id)
        return ids.length > 0 && Math.min(...ids) === awareness.clientID
    }

    const render = async () => {
        if (!alive || rendering || !dirty || !amRenderer()) {return}
        const end = project.lastRegionAction()
        if (end <= 0) {return}
        if (project.tempoMap.intervalToSeconds(0, end) > MaxSeconds) {return}
        rendering = true
        dirty = false
        lastStart = Date.now()
        try {
            const audio = await OpusMixdown.render(project, Progress.Empty)
            const {bytes} = await OpusMixdown.encode(audio, SnapshotOpus, Progress.Empty)
            if (!alive) {return}
            await fetch(`/live/rooms/${encodeURIComponent(roomName)}/snapshot`, {
                method: "PUT", headers: {"Content-Type": "audio/ogg"}, body: bytes
            })
        } catch (error) {
            console.warn("[RoomSnapshot] could not make the lobby recording", error)
            dirty = true
        } finally {
            rendering = false
        }
    }

    const schedule = () => {
        window.clearTimeout(timer)
        const wait = Math.max(QuietMillis, MinGapMillis - (Date.now() - lastStart))
        timer = window.setTimeout(() => render().finally(() => {if (dirty) {schedule()}}), wait)
    }
    const onUpdate = () => {
        dirty = true
        schedule()
    }
    doc.on("update", onUpdate)
    schedule()
    return {
        terminate: () => {
            alive = false
            window.clearTimeout(timer)
            doc.off("update", onUpdate)
        }
    }
}
