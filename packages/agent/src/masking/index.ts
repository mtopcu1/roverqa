// Credential-field masking for stored screenshots (spec §10).
export { blurRects, blurRectsInPlace, MASK_PADDING_PX } from './blur.js';
export { CredentialFieldMasker, credentialInputs, MASK_RESET_PHASH_DISTANCE, type MaskableCredential } from './fields.js';
export { type Credential, type CredentialHands, credentialHands } from './hands.js';
