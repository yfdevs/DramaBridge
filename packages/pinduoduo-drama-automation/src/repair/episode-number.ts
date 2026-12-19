// Normalize punctuation and full-width digits without removing meaningful parts of a drama name.
function clean(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .trim();
}

function cleanName(value: string) {
  return clean(value)
    .replace(/^《(.+)》$/, "$1")
    .replace(/\s+/g, "");
}

function cleanWork(value: string) {
  return clean(value)
    .replace(/[\s.。!！,，、]+$/, "")
    .replace(/\.(?:mp4|mov|m4v|mkv|avi)$/i, "")
    .replace(/[\s.。!！,，、]+$/, "");
}

const digits = "零一二三四五六七八九";

function chineseNumber(raw: string) {
  const value = raw.replace(/〇/g, "零").replace(/两/g, "二");
  if (
    !/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(value) &&
    !/^[一二三四五六七八九]百(?:零[一二三四五六七八九]|[一二三四五六七八九]十[一二三四五六七八九]?)?$/.test(
      value,
    ) &&
    !/^[一二三四五六七八九]$/.test(value)
  )
    return 0;
  let n = 0,
    digit = 0;
  for (const ch of value) {
    if (ch === "百" || ch === "十") {
      n += (digit || 1) * (ch === "百" ? 100 : 10);
      digit = 0;
    } else digit = digits.indexOf(ch);
  }
  return n + digit;
}

// Keep an explicit separator after a numeric drama title. "故事2 50" is
// unambiguous, but "故事250" may name a different drama.
function workSuffix(drama: string, work?: string | null) {
  if (!work) return;
  const name = cleanName(drama);
  if (!name) return;
  const value = cleanWork(work);
  const full = value.replace(/\s+/g, "");
  const prefix = ["《" + name + "》", "【" + name + "】", "[" + name + "]", name].find((p) =>
    full.startsWith(p),
  );
  if (!prefix) return;
  const tail = full.slice(prefix.length);
  if (/^\d/.test(tail) && /\d$/.test(prefix)) {
    const separated = /\s+(\d{1,6}(?:\s*[集话回期])?)$/.exec(value);
    if (separated?.[1]?.replace(/\s+/g, "") !== tail) return;
  }
  return tail;
}

// A number at the end of a title is not necessarily an episode number. Consume the
// exact known drama name first, then accept only a complete episode suffix.
export function episodeNumber(drama: string, work?: string | null): number | undefined {
  const tail = workSuffix(drama, work);
  if (!tail) return;
  const suffix = tail
    .replace(/^[-—–_·:|﹣]+/, "")
    .replace(/(?:\((?:大结局|完结)\)|【(?:大结局|完结)】)$/, "")
    .replace(/^(?:\((.+)\)|【(.+)】|\[(.+)\])$/, "$1$2$3");
  const match = /^(?:第|ep\.?)?(\d{1,6})(?:集|话|回|期)?$/i.exec(suffix);
  const cn = /^第([零〇一二三四五六七八九十百两]+)(?:集|话|回|期)$/.exec(suffix);
  const number = match ? Number(match[1]) : cn ? chineseNumber(cn[1]!) : 0;
  return number >= 1 && number <= 100000 ? number : undefined;
}

// A bound topic already supplies the drama identity. Some of its works have
// only the episode marker, without a drama name. This never applies to search hits alone.
export function boundEpisodeNumber(drama: string, name?: string | null) {
  if (!name) return;
  const exact = episodeNumber(drama, name);
  if (exact) return exact;
  return /^(?:第|ep\.?\s*\d|\d+集)/i.test(clean(name))
    ? episodeNumber(drama, drama + "-" + name)
    : undefined;
}

// A known ID can carry the episode in either field. When both supply a
// number they must agree, including during the final replacement check.
export function boundWorkNumber(drama: string, desc: string | null | undefined, title: unknown) {
  const fromDesc = boundEpisodeNumber(drama, desc);
  const fromTitle = typeof title === "string" ? boundEpisodeNumber(drama, title) : undefined;
  if (fromDesc && fromTitle && fromDesc !== fromTitle) return;
  return fromDesc ?? fromTitle;
}

export function resemblesEpisode(drama: string, work?: string | null) {
  const tail = workSuffix(drama, work);
  if (tail === undefined) return false;
  // A title search for "故事" also returns "故事2-50" and "故事第二季-50".
  // Do not let those block the first drama. "故事-1-2" remains ambiguous.
  if (
    /^(?:\d+|第?[一二三四五六七八九十\d]+[季部])(?:[-—–_·:|﹣]+|第)(?:第|ep\.?)?\d+[集话回期]?$/i.test(
      tail,
    )
  )
    return false;
  return /^(?:$|[-—–_·:|﹣第(【[\d]|ep\.?\d)/i.test(tail);
}

export function splitEpisodeTitle(title: string) {
  const value = cleanWork(title);
  const match =
    /^(.*?)(?:\s*[-—–_·:|﹣]+\s*(?:第\s*)?|\s*第\s*)(\d{1,6})\s*(?:集|话|回|期)?$/i.exec(value);
  if (match && episodeNumber(match[1]!, value))
    return { drama: match[1]!.trim(), episode: match[2]! };
  return { drama: "", episode: "" };
}
