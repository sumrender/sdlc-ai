/**
 * The single same-origin path sanitiser lives in `@sdlc-ai/shared` so the web
 * app, marketing site and API share one implementation.
 */
export { safeSameOriginPath, sanitizeReturnTo, type SameOriginPathOptions } from "@sdlc-ai/shared";
