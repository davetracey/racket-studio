import {Errors, Option, panic, RuntimeNotifier, TimeSpan, UUID} from "@opendaw/lib-std"
import {BoxGraph} from "@opendaw/lib-box"
import {Promises} from "@opendaw/lib-runtime"
import {BoxIO, UserInterfaceBox} from "@opendaw/studio-boxes"
import {ProjectSkeleton} from "@opendaw/studio-adapters"
import {Project, ProjectEnv, ProjectMigration} from "../project"
import {YSync} from "./YSync"
import * as Y from "yjs"
import {WebsocketProvider} from "y-websocket"

// https://inspector.yjs.dev/

export namespace YService {
    const USE_LOCAL_SERVER = false
    const LOCAL_SERVER_URL = "wss://localhost:1234"
    const ONLINE_SERVER_URL = `${globalThis.location?.protocol === "https:" ? "wss" : "ws"}://${globalThis.location?.host}/live`
    const serverUrl = USE_LOCAL_SERVER ? LOCAL_SERVER_URL : ONLINE_SERVER_URL

    export type RoomResult = { project: Project, provider: WebsocketProvider }

    export const getOrCreateRoom = async (optProject: Option<Project>,
                                          env: ProjectEnv,
                                          roomName: string,
                                          params: Record<string, string> = {}): Promise<RoomResult> => {
        if (roomName === "signaling") {return panic("Invalid room name: signaling")}
        const doc = new Y.Doc()
        const provider: WebsocketProvider = new WebsocketProvider(serverUrl, roomName, doc, {params})
        console.debug("clientID:", doc.clientID)
        console.debug("Provider url:", provider.url)
        if (!provider.synced) {
            const {resolve, promise} = Promise.withResolvers<void>()
            const onSync = (isSynced: boolean) => {
                if (isSynced) {
                    provider.off("sync", onSync)
                    resolve()
                }
            }
            provider.on("sync", onSync)
            await Promises.timeout(promise, TimeSpan.seconds(10), "Timeout 'synced'")
                .catch(error => {
                    provider.destroy()
                    throw error
                })
        }
        const boxes = doc.getMap("boxes")
        const isRoomEmpty = boxes.size === 0
        if (isRoomEmpty) {
            const project = optProject.match({
                none: () => Project.new(env),
                some: project => project.copy()
            })
            const sync = await YSync.populateRoom({boxGraph: project.boxGraph, boxes})
            project.own(sync)
            project.attachLiveSync(sync)
            return {project, provider}
        } else {
            if (optProject.nonEmpty()) {
                const hasChanges = optProject.mapOr(({editing}) => editing.hasUnsavedChanges(), false)
                const approved = await RuntimeNotifier.approve({
                    headline: "Room Already Exists",
                    message: hasChanges
                        ? "Joining will replace your current project. You will lose all progress!"
                        : "Do you want to join it?",
                    approveText: "Join",
                    cancelText: "Cancel"
                })
                if (!approved) {
                    return Promise.reject(Errors.AbortError)
                }
            }
            const boxGraph = new BoxGraph<BoxIO.TypeMap>(Option.wrap(BoxIO.create))
            const sync = await YSync.joinRoom({boxGraph, boxes})
            const mandatoryBoxes = ProjectSkeleton.findMandatoryBoxes(boxGraph)
            const skeleton: ProjectSkeleton = {boxGraph, mandatoryBoxes}
            await ProjectMigration.migrate(env, skeleton)
            const project = Project.fromSkeleton(env, skeleton, false)
            boxGraph.beginTransaction()
            // TODO How takes care to remove the user interface boxes?
            const userInterfaceBox = UserInterfaceBox.create(boxGraph, UUID.generate(),
                box => box.root.refer(mandatoryBoxes.rootBox.users))
            boxGraph.endTransaction()
            project.follow(userInterfaceBox)
            project.own(sync)
            project.attachLiveSync(sync)
            return {project, provider}
        }
    }
}