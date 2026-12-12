/**
 * The single same-origin path sanitiser lives in the marketing site package
 * (which the web app already imports for the landing page) so both apps share
 * one implementation.
 */
export { safeSameOriginPath, sanitizeReturnTo, type SameOriginPathOptions } from "../../../site/src/lib/safe-url";
