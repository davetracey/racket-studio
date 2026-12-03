// our fork: the library is served from our own site, behind the site password, so no extra
// Authorization header is sent (it would replace the browser's own sign-in and get refused).
const username = "openDAW"
const password = "prototype"
export const base64Credentials = btoa(`${username}:${password}`)
export const OpenDAWHeaders: RequestInit = {
    method: "GET",
    credentials: "same-origin"
}
