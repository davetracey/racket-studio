import {Promises} from "@opendaw/lib-runtime"
import {OpenSampleAPI} from "./OpenSampleAPI"

// Tags worked out for our library by tools/tag_library.py on the coding server
// (names and folders first, then listening). Served next to index.json.
export type SampleTag = {
    readonly name?: string
    readonly dur?: number
    readonly type?: "loop" | "one-shot"
    readonly cat?: string
    readonly kit?: string
    readonly bpm?: number
    readonly bars?: number
    readonly key?: string
    readonly genres?: ReadonlyArray<string>
    readonly silent?: boolean
}

export namespace SampleTags {
    export const File = `${OpenSampleAPI.FileRoot}/tags.json`

    const memoized = Promises.memoizeAsync(async (): Promise<ReadonlyMap<string, SampleTag>> => {
        const response = await fetch(File, {credentials: "same-origin"})
        if (!response.ok) {return new Map()}
        const json: unknown = await response.json()
        const samples = typeof json === "object" && json !== null ? Reflect.get(json, "samples") : null
        if (typeof samples !== "object" || samples === null) {return new Map()}
        return new Map(Object.entries(samples as Record<string, SampleTag>))
    })

    export const load = (): Promise<ReadonlyMap<string, SampleTag>> => memoized().catch(() => new Map())
}
