/** Shared by cloud transfer and download scans; serialized into the share page. */
export function matchBaiduEpisodeIndex(filename: string): number | undefined {
  const stem = String(filename || '').replace(/\.[^.]+$/, '').trim();
  // Editors often prefix exports with a project date, e.g. 10月11日 (3)(1)-46.
  const datedExport = stem.match(/^(?:\d{4}年)?\d{1,2}月\d{1,2}[日号].*[-_]\s*(\d{1,4})$/u);
  const match = datedExport ?? stem.match(/第\s*(\d+)\s*集/)
    ?? stem.match(/^(?:ep|episode|e)[\s._-]*(\d+)$/i)
    ?? stem.match(/[（(]\s*(\d{1,4})\s*[）)]\s*$/)
    ?? stem.match(/^(?:ep|episode|e)[\s._-]*(\d{1,4})(?=[\s._—–-]+\S)/i)
    ?? stem.match(/^(\d{1,3})(?=\s+\S|[\u3400-\u9fff])/u)
    ?? stem.match(/^(\d{1,4})\s*[·•・、，,。．._—–-]\s*\S/u)
    ?? stem.match(/(\d{1,4})\s*(?:集|episode|ep|e)?\s*$/i);
  const index = Number(match?.[1]);
  return Number.isInteger(index) && index > 0 ? index : undefined;
}
