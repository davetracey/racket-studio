import {DefaultObservableValue, Editing, Nullable, ObservableValue, Subscription, Terminable, Terminator} from "@opendaw/lib-std"
import * as Y from "yjs"
import type {Awareness} from "y-protocols/awareness"

// Our fork (Racket): host settings, join requests and the rules for people's own Claudes in a room.
// Everything lives in the room's shared Y doc, so every member and the Live Rooms server see the same state.
//   racket          host, hostId (awareness client id), locked, ai ("on" | "ask" | "off"),
//                   guests ("edit" | "listen"), ended + endedBy (the host ended the room; the server closes it)
//   racket-members  member key -> name. The server lets these back in when the room is locked.
//   racket-asks     ask id -> {name, at, status: "waiting" | "allowed" | "refused"}, written by the server
//   racket-ai       owner client id -> {who, title, state, at, stop?, undo?, answer?}

export type AiMode = "on" | "ask" | "off"
export type AiState = "asking" | "working" | "done" | "stopped" | "refused" | "undone" | "expired"

export type AiActivity = {
    readonly owner: string
    readonly who: string
    readonly title: string
    readonly state: AiState
    readonly at: number
    readonly note?: string
    readonly stop?: boolean
    readonly undo?: boolean
    readonly answer?: "allow" | "refuse"
}

export type JoinAsk = { readonly id: string, readonly name: string, readonly at: number, readonly status: string }

const AskWaitMillis = 45_000

export class RoomControls implements Terminable {
    static #current: Nullable<RoomControls> = null
    static get current(): Nullable<RoomControls> {return RoomControls.#current}

    readonly #terminator = new Terminator()
    readonly #doc: Y.Doc
    readonly #awareness: Awareness
    readonly #name: string
    readonly #settings: Y.Map<unknown>
    readonly #members: Y.Map<unknown>
    readonly #asks: Y.Map<unknown>
    readonly #ai: Y.Map<unknown>
    readonly #changed = new DefaultObservableValue<number>(0)

    #editing: Nullable<Editing> = null
    #editSubscription: Nullable<Subscription> = null
    #editedSinceDone = false
    #cancelTask: Nullable<() => void> = null

    constructor(doc: Y.Doc, awareness: Awareness, name: string, memberKey: string, editing: Editing) {
        this.#doc = doc
        this.#awareness = awareness
        this.#name = name
        this.#editing = editing
        this.#settings = doc.getMap("racket")
        this.#members = doc.getMap("racket-members")
        this.#asks = doc.getMap("racket-asks")
        this.#ai = doc.getMap("racket-ai")
        doc.transact(() => {
            this.#members.set(memberKey, name)
            if (!this.#settings.has("host")) {
                this.#settings.set("host", name)
                this.#settings.set("hostId", this.#awareness.clientID)
                this.#settings.set("locked", false)
                this.#settings.set("ai", "on")
            }
            this.#ai.delete(this.#ownerKey)
        })
        const bump = () => this.#changed.setValue(this.#changed.getValue() + 1)
        const onAi = () => {
            this.#handleRequestsForMe()
            bump()
        }
        this.#settings.observe(bump)
        this.#asks.observe(bump)
        this.#ai.observe(onAi)
        awareness.on("change", bump)
        this.#terminator.own({
            terminate: () => {
                this.#settings.unobserve(bump)
                this.#asks.unobserve(bump)
                this.#ai.unobserve(onAi)
                awareness.off("change", bump)
                this.#editSubscription?.terminate()
                if (this.#ai.get(this.#ownerKey) !== undefined) {this.#ai.delete(this.#ownerKey)}
            }
        })
        RoomControls.#current = this
        this.#terminator.own({terminate: () => {if (RoomControls.#current === this) {RoomControls.#current = null}}})
    }

    get changed(): ObservableValue<number> {return this.#changed}
    get myName(): string {return this.#name}
    get host(): string {return String(this.#settings.get("host") ?? "")}
    get locked(): boolean {return this.#settings.get("locked") === true}
    get aiMode(): AiMode {
        const mode = this.#settings.get("ai")
        return mode === "ask" || mode === "off" ? mode : "on"
    }
    get hostId(): number | null {
        const hostId = this.#settings.get("hostId")
        return typeof hostId === "number" ? hostId : null
    }
    get isHost(): boolean {return this.#settings.get("hostId") === this.#awareness.clientID}
    get hostIsHere(): boolean {
        const hostId = this.#settings.get("hostId")
        return typeof hostId === "number" && this.#awareness.getStates().has(hostId)
    }
    get myClientId(): number {return this.#awareness.clientID}

    takeOverAsHost(): void {
        if (this.hostIsHere && !this.isHost) {return}
        this.#doc.transact(() => {
            this.#settings.set("host", this.#name)
            this.#settings.set("hostId", this.#awareness.clientID)
        })
    }

    setLocked(locked: boolean): void {if (this.isHost) {this.#settings.set("locked", locked)}}

    // guests "listen": only the host changes the song. The room screen goes read-only and Claudes are refused.
    get guestsListen(): boolean {return this.#settings.get("guests") === "listen"}
    get canEdit(): boolean {return this.isHost || !this.guestsListen}
    setGuestsListen(listen: boolean): void {if (this.isHost) {this.#settings.set("guests", listen ? "listen" : "edit")}}

    get ended(): Nullable<string> {
        return this.#settings.get("ended") === true ? String(this.#settings.get("endedBy") ?? "The host") : null
    }
    endRoom(): void {
        if (!this.isHost) {return}
        this.#doc.transact(() => {
            this.#settings.set("endedBy", this.#name)
            this.#settings.set("endedAt", Date.now())
            this.#settings.set("ended", true)
        })
    }

    setAiMode(mode: AiMode): void {if (this.isHost) {this.#settings.set("ai", mode)}}

    joinAsks(): ReadonlyArray<JoinAsk> {
        const asks: Array<JoinAsk> = []
        this.#asks.forEach((value, id) => {
            const ask = value as { name?: string, at?: number, status?: string }
            if (ask?.status === "waiting") {
                asks.push({id, name: String(ask.name ?? "Someone"), at: Number(ask.at ?? 0), status: "waiting"})
            }
        })
        return asks.sort((a, b) => a.at - b.at)
    }

    answerJoin(id: string, allow: boolean): void {
        if (!this.isHost) {return}
        const ask = this.#asks.get(id) as Record<string, unknown> | undefined
        if (ask === undefined) {return}
        this.#asks.set(id, {...ask, status: allow ? "allowed" : "refused"})
    }

    activities(): ReadonlyArray<AiActivity> {
        const list: Array<AiActivity> = []
        this.#ai.forEach((value, owner) => list.push({...(value as AiActivity), owner}))
        return list.sort((a, b) => b.at - a.at)
    }

    isMine(activity: AiActivity): boolean {return activity.owner === this.#ownerKey}

    answerAi(activity: AiActivity, allow: boolean): void {
        if (activity.state !== "asking") {return}
        this.#patch(activity.owner, {answer: allow ? "allow" : "refuse"})
    }

    stopAi(activity: AiActivity): void {
        if (activity.state === "working" || activity.state === "asking") {this.#patch(activity.owner, {stop: true})}
    }

    undoAi(activity: AiActivity): void {
        if (activity.state === "done" || activity.state === "stopped") {this.#patch(activity.owner, {undo: true})}
    }

    dismissAi(activity: AiActivity): void {
        if (activity.state !== "working" && activity.state !== "asking") {this.#ai.delete(activity.owner)}
    }

    // ----- called by this person's own agent connection -----

    // null: go ahead. A string: the reason to give the agent.
    async beforeAgentChange(title: string, cancel: () => void): Promise<Nullable<string>> {
        const mode = this.aiMode
        const mine = this.#ai.get(this.#ownerKey) as AiActivity | undefined
        if (mode === "off") {
            return "The host of this room has switched off changes by AI. Stop and tell the user."
        }
        if (!this.canEdit) {
            return "The host has set this room so guests only listen, so you can't change the song. Stop and tell the user."
        }
        if (mine?.state === "working") {
            if (mine.title !== title) {this.#patch(this.#ownerKey, {title})}
            return null
        }
        this.#cancelTask = cancel
        const who = `${this.#name}'s Claude`
        if (mode === "ask") {
            this.#ai.set(this.#ownerKey, {who, title, state: "asking", at: Date.now()})
            const answer = await this.#waitForAnswer()
            if (answer !== "allow") {
                this.#patch(this.#ownerKey, {state: answer === "refuse" ? "refused" : "expired"})
                return answer === "refuse"
                    ? `The room said no to "${title}". Stop and tell the user.`
                    : "Nobody in the room answered in time. Tell the user the room needs to press Allow, then try again."
            }
        }
        this.#ai.set(this.#ownerKey, {who, title, state: "working", at: Date.now()})
        return null
    }

    agentTaskEnded(): void {
        const mine = this.#ai.get(this.#ownerKey) as AiActivity | undefined
        this.#cancelTask = null
        if (mine?.state !== "working") {return}
        this.#patch(this.#ownerKey, {state: "done", at: Date.now(), stop: false})
        this.#watchEditsAfterTask()
    }

    terminate(): void {this.#terminator.terminate()}

    get #ownerKey(): string {return String(this.#awareness.clientID)}

    #patch(owner: string, fields: Partial<AiActivity>): void {
        const current = this.#ai.get(owner) as AiActivity | undefined
        if (current === undefined) {return}
        this.#ai.set(owner, {...current, ...fields})
    }

    #waitForAnswer(): Promise<"allow" | "refuse" | "timeout"> {
        return new Promise(resolve => {
            const check = () => {
                const mine = this.#ai.get(this.#ownerKey) as AiActivity | undefined
                if (mine?.stop === true) {return finish("refuse")}
                if (mine?.answer === "allow" || mine?.answer === "refuse") {finish(mine.answer)}
            }
            const timer = window.setTimeout(() => finish("timeout"), AskWaitMillis)
            const finish = (answer: "allow" | "refuse" | "timeout") => {
                window.clearTimeout(timer)
                this.#ai.unobserve(check)
                resolve(answer)
            }
            this.#ai.observe(check)
        })
    }

    #watchEditsAfterTask(): void {
        this.#editSubscription?.terminate()
        this.#editedSinceDone = false
        // the task's own commit notifies first, so start listening on the next tick
        window.setTimeout(() => {
            this.#editSubscription = this.#editing?.subscribe(() => {this.#editedSinceDone = true}) ?? null
        }, 0)
    }

    // runs on the owner's computer: stop and undo requests from anyone in the room
    #handleRequestsForMe(): void {
        const mine = this.#ai.get(this.#ownerKey) as AiActivity | undefined
        if (mine === undefined) {return}
        if (mine.stop === true && mine.state === "working") {
            this.#patch(this.#ownerKey, {state: "stopped", stop: false, at: Date.now()})
            const cancel = this.#cancelTask
            this.#cancelTask = null
            cancel?.()
            this.#watchEditsAfterTask()
            return
        }
        if (mine.undo === true) {
            const editing = this.#editing
            if (this.#editedSinceDone || editing === null || !editing.canUndo()) {
                this.#patch(this.#ownerKey, {undo: false, note: `${this.#name} has edited since, so this can't be undone here`})
                return
            }
            editing.undo()
            this.#editSubscription?.terminate()
            this.#editSubscription = null
            this.#patch(this.#ownerKey, {undo: false, state: "undone", at: Date.now()})
        }
    }
}
