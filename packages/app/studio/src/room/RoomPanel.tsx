import css from "./RoomPanel.sass?inline"
import {isDefined, Lifecycle, Terminator} from "@opendaw/lib-std"
import {createElement, replaceChildren} from "@opendaw/lib-jsx"
import {Html} from "@opendaw/lib-dom"
import {StudioService} from "@/service/StudioService"
import {AiActivity, AiMode, RoomControls} from "@/room/RoomControls"

// Our fork (Racket): the room card in the studio. Host settings, join requests, and people's Claudes.

const className = Html.adoptStyleSheet(css, "RoomPanel")

const ModeLabels: Record<AiMode, string> = {on: "On", ask: "Ask first", off: "Off"}

const activityLine = (activity: AiActivity, mine: boolean): string => {
    const who = mine ? "Your Claude" : activity.who
    switch (activity.state) {
        case "asking":
            return `${who} wants to: ${activity.title}`
        case "working":
            return `${who} is working: ${activity.title}`
        case "done":
            return `${who} finished: ${activity.title}`
        case "stopped":
            return `${who} was stopped: ${activity.title}`
        case "refused":
            return `The room said no to ${who}: ${activity.title}`
        case "undone":
            return `Undone: ${who}, ${activity.title}`
        case "expired":
            return `Nobody answered ${who}: ${activity.title}`
    }
}

type Construct = { lifecycle: Lifecycle, service: StudioService }

export const RoomPanel = ({lifecycle, service}: Construct) => {
    const element: HTMLElement = <div className={className}/>
    element.dataset.racketPanel = ""
    element.style.display = "none"
    let collapsed = false
    const roomLifecycle = lifecycle.own(new Terminator())
    const render = (controls: RoomControls) => {
        const button = (text: string, onclick: () => void, kind: string = "") =>
            <button className={Html.buildClassList("btn", kind)} onclick={onclick}>{text}</button>
        const head = (
            <div className="head" onclick={() => {
                collapsed = !collapsed
                render(controls)
            }}>
                <span className="title">Room</span>
                <span className="sum">
                    {[controls.isHost ? "you're the host" : `host ${controls.host}`,
                        controls.locked ? "locked" : "open",
                        `Claudes ${ModeLabels[controls.aiMode].toLowerCase()}`].join(" · ")}
                </span>
                <span className="fold">{collapsed ? "+" : "–"}</span>
            </div>
        )
        if (collapsed) {
            replaceChildren(element, head)
            return
        }
        const settings = controls.isHost ? (
            <div className="settings">
                <div className="row">
                    <span className="label">Room</span>
                    {button("Open", () => controls.setLocked(false), controls.locked ? "" : "on")}
                    {button("Locked", () => controls.setLocked(true), controls.locked ? "on" : "")}
                </div>
                <div className="row">
                    <span className="label">Claudes</span>
                    {(["on", "ask", "off"] as const).map(mode =>
                        button(ModeLabels[mode], () => controls.setAiMode(mode), controls.aiMode === mode ? "on" : ""))}
                </div>
                <p className="hint">
                    {controls.locked ? "New people have to ask, and you let them in." : "Anyone with the link can join."}
                    {" "}
                    {controls.aiMode === "on" ? "Anyone's Claude can change the song." :
                        controls.aiMode === "ask" ? "A Claude asks the room before it changes anything." :
                            "Claudes can't touch the song."}
                </p>
            </div>
        ) : (
            <div className="settings">
                {!controls.hostIsHere && (
                    <div className="row">
                        <span className="label">{`${controls.host || "The host"} has left`}</span>
                        {button("Take over as host", () => controls.takeOverAsHost())}
                    </div>
                )}
            </div>
        )
        const asks = controls.isHost ? controls.joinAsks().map(ask => (
            <div className="item ask">
                <span className="line">{`${ask.name} wants to join`}</span>
                <span className="acts">
                    {button("Let in", () => controls.answerJoin(ask.id, true), "solid")}
                    {button("Not now", () => controls.answerJoin(ask.id, false))}
                </span>
            </div>
        )) : []
        const activities = controls.activities().map(activity => {
            const mine = controls.isMine(activity)
            return (
                <div className={Html.buildClassList("item", activity.state)}>
                    <span className="line">{activityLine(activity, mine)}</span>
                    {isDefined(activity.note) && <span className="note">{activity.note}</span>}
                    <span className="acts">
                        {activity.state === "asking" && !mine && button("Allow", () => controls.answerAi(activity, true), "solid")}
                        {activity.state === "asking" && !mine && button("Not now", () => controls.answerAi(activity, false))}
                        {(activity.state === "working" || activity.state === "asking") && button("Stop", () => controls.stopAi(activity))}
                        {(activity.state === "done" || activity.state === "stopped") && button("Undo", () => controls.undoAi(activity))}
                        {activity.state !== "working" && activity.state !== "asking" && button("Clear", () => controls.dismissAi(activity), "quiet")}
                    </span>
                </div>
            )
        })
        replaceChildren(element, head, settings, ...asks, ...activities)
    }
    lifecycle.own(service.roomAwareness.catchupAndSubscribe(() => {
        roomLifecycle.terminate()
        // RoomControls is created just before the room awareness is published
        const controls = RoomControls.current
        if (!isDefined(service.roomAwareness.getValue()) || controls === null) {
            element.style.display = "none"
            replaceChildren(element)
            return
        }
        element.style.display = ""
        roomLifecycle.own(controls.changed.subscribe(() => render(controls)))
        render(controls)
    }))
    return element
}
