/** Old channel records can contain empty ASCII/full-width parentheses and invisible spaces. */
export function youtubeAccountName(value:string){
  return value.replace(/(?:[\s\u200B-\u200F\u2060]*[(（][\s\u200B-\u200F\u2060]*[)）])+[\s\u200B-\u200F\u2060]*$/u,"").trim();
}
