// The constants module (deprecated in Node.js: use os.constants, fs.constants
// and crypto.constants)

import { ERRNO } from "../constants/errno.js";
import { CRYPTO_CONSTANTS, DLOPEN, FS_CONSTANTS, PRIORITIES, SIGNALS } from "../constants/system.js";

export default Object.freeze({
  ...DLOPEN,
  ...ERRNO,
  ...PRIORITIES,
  ...SIGNALS,
  ...FS_CONSTANTS,
  ...CRYPTO_CONSTANTS,
});
