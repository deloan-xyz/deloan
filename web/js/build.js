// Which kind of copy this is. In the repo it is the local development copy:
// it offers the private preview networks and the headless wallet shim in
// web/dev. site/deploy/publish.sh writes its own build.js (DEV = false) into
// the published copy and never ships web/dev, so neither can load there.
export const DEV = true;
