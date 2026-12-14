import {randomInt} from 'node:crypto';

// My Little Pony: Friendship is Magic screenshots. Source for each file:
// https://derpibooru.org/images/<numeric filename without extension>
// Original English name, local file, face centre (x, y) and image width in %.
const portraits=[
  ['Twilight Sparkle','1724558.png',55,44,134],
  ['Applejack','2555993.png',32,37,181],
  ['Fluttershy','170653.png',43,48,124],
  ['Rarity','1262368.png',47,38,195],
  ['Pinkie Pie','1738738.png',51,42,109],
  ['Rainbow Dash','1562670.png',46,41,129],
  ['Apple Bloom','2101800.png',51,49,128],
  ['Sweetie Belle','2133435.png',41,38,185],
  ['Scootaloo','2143991.png',62,45,209],
  ['Princess Celestia','244491.png',49,45,208],
  ['Princess Luna','876929.png',36,42,222],
  ['Princess Cadance','2914389.png',67,33,188],
  ['Shining Armor','1354993.png',51,36,274],
  ['Big McIntosh','1241933.png',40,41,150],
  ['Maud Pie','1424620.png',53,48,128],
  ['Trixie Lulamoon','1823873.png',55,42,132],
  ['Starlight Glimmer','1993393.png',62,43,258],
  ['Vinyl Scratch','2144015.jpg',56,48,214],
  ['Derpy Hooves','917553.png',53,47,189],
  ['Octavia Melody','2244711.png',36,41,163],
].map(([name,key,...frame])=>({name,key,frame}));

export const ponies=new Map(portraits.map(p=>[p.key,p]));
const byName=new Map(portraits.map(p=>[p.name.toLowerCase(),p]));

// A custom name can match a character even when its portrait is different.
export function reservedPortraits(members){
  const keys=new Set();
  for(const member of members){
    keys.add(member.avatar);
    const named=byName.get(member.name.toLowerCase());
    if(named)keys.add(named.key);
  }
  return keys;
}

// Selection and insertion run synchronously, including simultaneous joins.
export function identity(members,input,previous=null){
  const typed=String(input.name??'').trim().slice(0,32).trim();
  const pony=input.pony===true||!typed;
  const occupied=reservedPortraits([...members.values()].filter(m=>m!==previous));
  const preferred=ponies.has(input.avatar)?input.avatar:byName.get(typed.toLowerCase())?.key||(!pony&&previous?.avatar);
  const avoid=pony&&previous&&!input.avatar?previous.avatar:input.avoid;
  const available=portraits.filter(p=>!occupied.has(p.key)&&p.key!==avoid);
  const picked=available.find(p=>p.key===preferred)||available[randomInt(available.length)];
  return {name:pony?picked.name:typed,avatar:picked.key,pony};
}
