import css from "./ViewSwitch.sass?inline"
import {DefaultObservableValue, Lifecycle} from "@opendaw/lib-std"
import {createElement} from "@opendaw/lib-jsx"
import {Html} from "@opendaw/lib-dom"

// Our fork (Racket): Simple view by default, Pro shows the full studio. Every instrument and effect stays
// reachable in both. Anything marked data-pro-only, and the Mixer panel, hides in Simple view.

const className = Html.adoptStyleSheet(css, "ViewSwitch")

const StorageKey = "racket-view"

const simpleRules = new CSSStyleSheet()
simpleRules.replaceSync(`
body.racket-simple [data-pro-only] {display: none !important}
body.racket-simple [data-panel-type="Mixer"] {display: none !important}
`)
document.adoptedStyleSheets = [...document.adoptedStyleSheets, simpleRules]

export namespace RacketView {
    const read = (): "simple" | "pro" => {
        try {return localStorage.getItem(StorageKey) === "pro" ? "pro" : "simple"} catch {return "simple"}
    }
    export const mode = new DefaultObservableValue<"simple" | "pro">(read())
    const apply = () => document.body.classList.toggle("racket-simple", mode.getValue() === "simple")
    apply()
    mode.subscribe(() => {
        apply()
        try {localStorage.setItem(StorageKey, mode.getValue())} catch {/* private mode */}
    })
}

export const ViewSwitch = ({lifecycle}: { lifecycle: Lifecycle }) => {
    const simple: HTMLButtonElement = <button title="Simple view: the essentials">Simple</button>
    const pro: HTMLButtonElement = <button title="Pro view: the full studio">Pro</button>
    const update = () => {
        const isPro = RacketView.mode.getValue() === "pro"
        simple.classList.toggle("on", !isPro)
        pro.classList.toggle("on", isPro)
        simple.setAttribute("aria-pressed", String(!isPro))
        pro.setAttribute("aria-pressed", String(isPro))
    }
    simple.onclick = () => RacketView.mode.setValue("simple")
    pro.onclick = () => RacketView.mode.setValue("pro")
    lifecycle.own(RacketView.mode.subscribe(update))
    update()
    return <div className={className} role="group" aria-label="View">{simple}{pro}</div>
}
