// Hotel input uses the Beijing civil clock, never the browser's local zone.
export function hotelMinute(value:string):string {
  const time=Date.parse(value.length===16?value+':00+08:00':value);
  return Number.isFinite(time)?new Date(time+8*3600000).toISOString().slice(0,16).replace('T',' '):'—';
}
export function hotelInput(value:string):string|null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)||hotelMinute(value)!==value.replace('T',' '))return null;
  return value+':00+08:00';
}
export function minutesValue(value:string,min:number):number|null {
  const n=Number(value);
  return /^\d+$/.test(value)&&Number.isSafeInteger(n)&&n>=min?n:null;
}
