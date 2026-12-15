// Prints the .env lines for the admin login.
//   npm run admin:hash -- "<password>" "<answer>"
// The answer is saved lowercased and without spaces, the way the login compares it.
// Also prints a new ADMIN_TOKEN_SECRET (replacing it logs out every open session).
const crypto = require("crypto");
const { hashSecret, normalizeAnswer } = require("../utils/auth");

const [password, answer] = process.argv.slice(2);
if (!password || !answer) {
  console.error('Usage: npm run admin:hash -- "<password>" "<answer>"');
  process.exit(1);
}
console.log(`ADMIN_PASSWORD_HASH=${hashSecret(password)}`);
console.log(`ADMIN_ANSWER_HASH=${hashSecret(normalizeAnswer(answer))}`);
console.log(`ADMIN_TOKEN_SECRET=${crypto.randomBytes(32).toString("base64url")}`);
