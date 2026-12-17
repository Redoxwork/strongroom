// @stellar/stellar-sdk expects Node's Buffer in the browser.
import { Buffer } from "buffer";
globalThis.Buffer = globalThis.Buffer || Buffer;
