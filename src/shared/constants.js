const XLINK = 'http://www.w3.org/1999/xlink';
const IMG_RE = /https?:\/\/streaming-ebook\.books\.com\.tw\/[^\s"'<>]+\/(?:i-(\d+)|cover)\.jpg[^\s"'<>]*/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
