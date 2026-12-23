// Makes old tags readable: Chinese saved as GBK but read as Western letters,
// stand-ins for missing names, and advertisements in the genre field.

const WESTERN = "€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ"; // Windows-1252, 0x80 to 0x9f
const gbk = new TextDecoder("gb18030", { fatal: true });

function decode(bytes) {
  try {
    return gbk.decode(bytes);
  } catch {
    return "";
  }
}

export function repair(text) {
  if (!text || !/[\u00a1-\u00ff]{2}/.test(text)) return text || "";
  const bytes = [];
  for (const letter of text) {
    const code = letter.codePointAt(0);
    const western = WESTERN.indexOf(letter);
    if (code <= 0xff) bytes.push(code);
    else if (western >= 0) bytes.push(0x80 + western);
    else return text; // has other characters already, so it was read correctly
  }
  // Old tags were cut at 30 bytes, sometimes in the middle of a character.
  const read = decode(new Uint8Array(bytes)) || decode(new Uint8Array(bytes.slice(0, -1)));
  const high = bytes.filter((byte) => byte >= 0x80).length;
  const common = [...read].filter((letter) => /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef·]/.test(letter)).length;
  // Real Western names have single accented letters, not pairs of them.
  let pairs = 0;
  for (const run of text.match(/[^\x00-\x7f]+/g)) if (run.length > 1) pairs += run.length;
  return common >= 2 && common * 2 >= high * 0.8 && pairs >= high * 0.8 ? read : text;
}

export const known = (text) => (/^\[?unknown (artist|album)\]?$/i.test(text || "") ? "" : repair(text));

const advert = /www\.|https?:|\.(com|net|cn|cc)\b|q\s*q\s*[:：]?\s*\d|客服|微信|\d{6,}/i;
export const genre = (text) => {
  const name = repair(text);
  return advert.test(name) ? "" : name;
};
