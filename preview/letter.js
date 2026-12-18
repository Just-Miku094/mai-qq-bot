'use strict';
/*! Inline icon shapes from lucide-static v1.94.0. No external assets.
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
(()=>{
  const symbols={
    home:'<circle cx="12" cy="12" r="10"/> <path d="m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z"/>',
    rooms:'<path d="M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/> <path d="M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1"/>',
    memory:'<path d="M2 6h4"/> <path d="M2 10h4"/> <path d="M2 14h4"/> <path d="M2 18h4"/> <rect width="16" height="20" x="4" y="2" rx="2"/> <path d="M15 2v20"/> <path d="M15 7h5"/> <path d="M15 12h5"/> <path d="M15 17h5"/>',
    voice:'<path d="M2 10v3"/> <path d="M6 6v11"/> <path d="M10 3v18"/> <path d="M14 8v7"/> <path d="M18 5v13"/> <path d="M22 10v3"/>',
    cabin:'<path d="M18 8c0 3.613-3.869 7.429-5.393 8.795a1 1 0 0 1-1.214 0C9.87 15.429 6 11.613 6 8a6 6 0 0 1 12 0"/> <path d="M4.474 15h-.197a1 1 0 0 0-.969.753l-1.097 4.35a1.5 1.5 0 0 0 1.444 1.898L20.344 22a1.5 1.5 0 0 0 1.446-1.897l-1.098-4.35a1 1 0 0 0-.969-.753h-.197"/> <circle cx="12" cy="8" r="2"/>',
    control:'<path d="M10 5H3"/> <path d="M12 19H3"/> <path d="M14 3v4"/> <path d="M16 17v4"/> <path d="M21 12h-9"/> <path d="M21 19h-5"/> <path d="M21 5h-7"/> <path d="M8 10v4"/> <path d="M8 12H3"/>',
    events:'<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/> <path d="M3 3v5h5"/> <path d="M12 7v5l4 2"/>',
    profile:'<path d="M2 21a8 8 0 0 1 10.821-7.487"/> <path d="M21.378 16.626a1 1 0 0 0-3.004-3.004l-4.01 4.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/> <circle cx="10" cy="8" r="5"/>',
    stickers:'<path d="M21 9a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z"/> <path d="M15 3v5a1 1 0 0 0 1 1h5"/> <path d="M8 13h.01"/> <path d="M16 13h.01"/> <path d="M10 16s.8 1 2 1c1.3 0 2-1 2-1"/>',
    analysis:'<path d="M12 16v5"/> <path d="M16 14.639V21"/> <path d="M20 10.656V21"/> <path d="m22 3-8.646 8.646a.5.5 0 0 1-.708 0L9.354 8.354a.5.5 0 0 0-.707 0L2 15"/> <path d="M4 18.463V21"/> <path d="M8 14.656V21"/>',
    migration:'<path d="M10.5 22H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v6"/> <path d="M14 2v5a1 1 0 0 0 1 1h5"/> <path d="m14 20 2 2 4-4"/>',
    access:'<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/> <path d="m9 12 2 2 4-4"/>',
    search:'<path d="m21 21-4.34-4.34"/> <circle cx="11" cy="11" r="8"/>',
    refresh:'<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/> <path d="M21 3v5h-5"/> <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/> <path d="M8 16H3v5"/>',
    brushes:'<path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z"/> <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/> <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/> <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/> <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/>',
    post:'<path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0z"/> <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10"/>',
    stamp:'<path d="M14 13V8.5C14 7 15 7 15 5a3 3 0 0 0-6 0c0 2 1 2 1 3.5V13"/> <path d="M20 15.5a2.5 2.5 0 0 0-2.5-2.5h-11A2.5 2.5 0 0 0 4 15.5V17a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1z"/> <path d="M5 22h14"/>',
    route:'<path d="M9 5h8.5a1 1 0 0 1 0 7h-11a1 1 0 0 0 0 7H15"/> <circle cx="18" cy="19" r="3"/> <circle cx="6" cy="5" r="3"/>',
    arrow:'<path d="M7 7h10v10"/> <path d="M7 17 17 7"/>',
    inbox:'<path d="M17 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 1-1.732"/> <path d="m22 5.5-6.419 4.179a2 2 0 0 1-2.162 0L7 5.5"/> <rect x="7" y="3" width="15" height="12" rx="2"/>',
    journey:'<path d="M4 10a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/> <path d="M8 10h8"/> <path d="M8 18h8"/> <path d="M8 22v-6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v6"/> <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/>'
  };
  const icon=(key,px=20)=>typeof key==='string'&&Object.hasOwn(symbols,key)&&Number.isInteger(px)&&px>0&&px<=64?
    '<svg aria-hidden="true" class="i" width="'+px+'" height="'+px+'" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none">'+symbols[key]+'</svg>':'';

  // Self-contained paper illustrations. Coordinates only, never interpolate page or chat content.
  const svg=(kind,box,content,fit='xMidYMid meet')=>
    '<svg class="letter-'+kind+'" aria-hidden="true" focusable="false" viewBox="0 0 '+box+
    '" preserveAspectRatio="'+fit+'" stroke-linecap="round" stroke-linejoin="round">'+content+'</svg>';
  const at=(position,drawing)=>'<g transform="'+position+'">'+drawing+'</g>';
  const path=(d,color='none',stroke='none',weight=1)=>
    '<path d="'+d+'" fill="'+color+'" stroke="'+stroke+'" stroke-width="'+weight+'"/>';
  const spark=(x,y,k,color='#fff',angle=0)=>at('translate('+x+' '+y+') scale('+k+') rotate('+angle+')',
    path('M-13 0 Q-1-1 0-16 Q1-1 13 0 Q1 1 0 16 Q-1 1-13 0Z',color));
  const star=(x,y,r,k,color,border)=>at('translate('+x+' '+y+') rotate('+r+') scale('+k+')',
    path('M0-17 5-5 18-6 8 3 11 16 0 9-12 15-8 2-17-7-5-5Z',color,border,2.8));
  const wheel=(x,y,k)=>at('translate('+x+' '+y+') scale('+k+')',
    '<circle r="42" fill="#ff9a29" stroke="#fffef4" stroke-width="4"/>'+
    '<circle r="35" fill="#fffde6" stroke="#ffca49" stroke-width="2"/>'+
    Array.from({length:8},(_,i)=>at('rotate('+i*45+')',
      path('M-1-5 Q-5-12-11-26 Q-12-31-1-31 Q12-31 10-26 L2-5Z',i%3?'#ffad2a':'#ffc738')+
      (i%2?'':path('M1-25 -1-18','none','#ffed9c',2.5)))).join('')+
    path('M24-34Q24-65 51-63Q44-38 24-34Z','#b4dc3c','#fff',3)+
    path('M25-35Q39-47 59-32Q44-21 25-35Z','#70b757','#fff',3));
  const note=(x,y,r,k,tone)=>at('translate('+x+' '+y+') rotate('+r+') scale('+k+')',
    path('M-50-34H50V34H-50Z','#d0ebff','#fff',9)+
    path('M-49 32-1-6 49 32Z','#f9fffd','#4591d9',2)+
    path('M-50-34H50L5 5Q0 9-5 5Z','#fff','#4591d9',2.6)+
    path('M-50-34H50V34H-50Z','none','#4591d9',2.8)+star(0,3,-8,.77,tone,'#fff')+
    path('M-40 20h12m-12 5h6','none','#6fbdf6',2.5));
  function lettering(){
    const brush='M36 19Q60 14 91 16L86 48Q55 47 34 51L36 19ZM35 35L86 31M31 63Q23 76 16 79M29 70L95 63M60 56Q57 83 60 100M32 87Q61 82 85 82M10 106Q58 97 101 102 M154 9L156 46Q155 55 144 50M130 27Q125 38 112 42M178 26Q193 31 199 44M126 74Q155 69 188 70M156 62Q155 74 153 98M109 104Q158 95 192 102C219 110 221 91 212 91Q204 91 208 98';
    const running='M24 8C39 1 29-8 12 1C-4 10 17 10 23 15C35 26 6 40 1 29Q-2 22 10 21M33 13L52 11M47 1C25 39 45 30 52 20M66 17C62 5 42 28 55 29Q60 29 67 15C60 39 80 25 80 12Q78 18 89 15C79 33 90 29 97 19M112 14C103 4 88 30 101 27Q109 26 123-5Q97 38 124 20M139 14C131 3 112 32 128 26Q135 26 149-5Q125 38 151 16M154 12C140 36 158 29 166 11Q154 38 179 15C187 4 174 10 178 16C199 30 162 31 174 24M190 11L210 9M204-2C181 39 201 23 213 17';
    return svg('title','340 140',
      at('rotate(-5 120 72) skewX(-4)',
        path(brush,'none','#104799',15)+path(brush,'none','#fffef0',10)+
        path('M32 18Q69 9 94 14M8 108Q22 104 39 104M125 76Q143 73 168 73','none','#fff',4))+
      spark(20,32,.9,'#fff27f',-19)+star(101,12,18,.46,'#fff8d3','#fff')+spark(177,12,.58)+
      star(228,51,13,1.12,'#ffb224','#fff')+spark(247,20,.54,'#ffed8b')+
      at('translate(103 110) rotate(-5)',
        path(running,'none','#104899',7)+path(running,'none','#fff9df',3.25)+
        path('M100 36Q150 30 210 27Q229 25 218 19','none','#ffdf60',2.7)));
  }
  function sky(){
    return svg('sky','1200 300',
      '<g class="letter-cirrus">'+
      path('M210 18 Q307-6 407 12Q307 1 210 18M268 46Q368 5 510 14Q370 16 268 46 M546 43Q677 9 795 12Q719 14 546 43 M798 190Q878 176 1082 180Q1005 172 798 190 M337 179Q395 159 446 164Q415 158 337 179','#fff')+
      path('M709 69Q905 10 952-20M710 76Q883 38 1024-12M419 121Q465 109 542 99','none','#f9ffff',1.7)+'</g>'+
      '<g class="letter-clouds">'+
      path('M305 314Q324 253 394 259C390 220 432 212 457 231C476 179 554 185 571 234Q619 213 657 254Q682 209 758 219C761 172 799 149 853 162Q875 84 943 103Q973 52 1042 81Q1090-16 1245 4V315Z','var(--cloud-back)')+
      path('M317 318Q348 256 426 278Q420 253 462 254Q487 210 520 245Q560 234 582 276Q604 260 633 277Q683 236 737 262Q743 222 784 229Q827 189 866 205Q924 114 981 139Q1020 80 1086 111Q1095 55 1153 58Q1184 21 1221 33V319Z','var(--cloud)')+
      path('M392 304Q442 262 488 293Q521 269 566 297L605 302Q724 257 800 288Q813 243 883 261Q936 184 989 230Q1072 109 1142 157Q1177 100 1220 136V315Z','var(--cloud-tint)')+
      path('M399 212Q427 198 454 216Q465 181 523 172M553 177Q577 185 587 214M847 106Q893 68 929 89Q951 49 976 54M1004 52Q1017 51 1025 59M1054 46Q1090 6 1110 9','none','#fffef2',2.4)+'</g>'+
      '<g class="letter-trail" fill="none" stroke="#fff" stroke-width="2.2" stroke-dasharray="8 9">'+
      '<path d="M-4 282C135 238 179 337 352 253S335 134 371 231C407 327 604 210 663 130S810 49 889 30C985 7 1078 87 1220-29"/>'+
      '</g>'+spark(19,66,.65)+spark(281,27,.68,'#ffdd5e',12)+spark(351,97,1.04)+spark(314,132,.51)+
      star(414,46,-12,.54,'none','#fff')+spark(712,238,.92,'#ffca45')+spark(778,75,.78)+
      spark(1174,85,.87,'#fff',15)+spark(837,44,.45)+spark(453,168,.62,'#fffad4',18)+
      path('M307 62l5 12-9 2-2-13M543 274l16 8-6 6-11-7 M1120 286l21-10 2 8-19 9','#ffe562')+
      path('M257 282l14-9 4 6-13 9 M788 41l9-14 6 3-10 16M869 221l20-9-3 8-15 5','#ffaf80'),
      'none');
  }
  function flight(){
    const wing='M124 93L401 28L230 221L209 149Z';
    return svg('flight','515 298',
      note(87,194,21,.52,'#37a7ef')+note(411,204,-12,.82,'#ff9c33')+
      '<g class="letter-far">'+note(138,41,-18,.34,'#ffb62e')+'</g>'+
      path('M26 132Q100 106 167 107M47 139L120 123M289 216L345 165M296 224L323 201','none','#fff6ce',3.1)+
      '<g class="letter-plane">'+
      path(wing,'#b0cefa','#f4fdff',11)+
      path('M124 93L401 28L209 149Z','#f9ffff','#2a71be',3)+
      path('M144 98L175 106L210 129L377 39L210 145Z','#c9eefd')+
      path('M209 149L401 28L230 221Z','#85c6fa','#2966b1',3)+
      path('M230 221L243 161L401 28Z','#2364b2','#2458a1',2)+
      path('M231 158L401 28L343 210Z','#fffefa','#fff',10)+
      path('M231 158L401 28L343 210Z','#fffefa','#336cb4',3)+
      path('M339 204L352 124L398 34Z','#bfedfa')+
      path('M145 90L262 62 M156 95L231 76','none','#499ada',2.2)+
      path('M275 163L321 183M285 159L300 165','none','#f89439',3.5)+
      star(326,132,20,.85,'#218dee','#3690dd')+
      path('M229 143L366 53M194 122L200 125','none','#2b8aca',1.8)+'</g>'+
      at('rotate(-16 248 261)',wheel(239,249,.78))+
      path('M222 270Q163 261 132 230M189 270Q159 259 145 250M417 36L432 25M426 53L446 54M413 15L418 3','none','#fff',3)+
      spark(65,86,.86,'#ffdf5e',-18)+spark(88,65,.38)+spark(353,242,1.16,'#ffb413',8)+
      spark(335,251,.47,'#ffac29',8)+star(450,127,-20,.65,'#ffba32','#fff')+
      star(170,218,13,.49,'none','#fff')+star(262,18,-25,.46,'#fff','#fff')+
      path('M75 257q2-23 22-23Q84 242 75 257M424 265q16-19 39-15Q445 253 424 265','#6bd4db'));
  }
  function station(){
    const orange='#e85b29',ink='#713833',glass='#345367',cream='#fff2bd';
    const windows=Array.from({length:5},(_,i)=>at('translate('+i*42+' 0)',
      '<rect x="4" y="71" width="35" height="43" rx="4" fill="'+glass+'" stroke="'+ink+'" stroke-width="2"/>'+
      path('M7 75H30L7 102Z M13 110L36 82V88L17 110Z','#668597')+
      path('M20 73V112 M5 92H36','none',ink,2.2))).join('');
    return svg('station','555 224',
      '<circle cx="323" cy="69" r="52" fill="#fff6ae"/>'+
      path('M48 106L128 87L159 75L197 23L220 25L271 76L345 103L396 68L477 112V224H48Z','#f69853')+
      path('M128 87L158 74L198 23L220 25L258 63L225 48L222 61L208 43L194 65L194 45Z','#fff3cf')+
      path('M88 58Q160 52 222 60L128 61L187 66Q124 62 88 69Z M285 74L390 66L334 73L410 74L278 79Z','#ffebb6')+
      path('M-4 212L89 134Q111 120 157 126L211 95L297 143L387 108Q460 60 548 95L571 232Z','#d3653f')+
      path('M50 116L548 26M169 92Q262 88 430 42M63 136Q248 123 555 50','none',ink,1.8)+
      path('M151 81V201M140 89L162 85M430 6V206M400 27L456 17M403 40L455 30M408 36L407 16M448 30L447 10','none',ink,5)+
      path('M-4 212Q65 173 144 189L214 164L489 171L570 142V239H0Z','#9e4530')+
      path('M0 212L553 208M50 224L553 216','none',cream,3)+
      at('translate(180 25) rotate(-1)',
        path('M134 43L169 23L106 1L74 23L132 44M92 0L131 0','none',ink,4)+
        path('M20 150H280L267 177L16 174Z',ink)+
        path('M5 162L3 61Q3 43 24 43H267Q293 43 297 70L303 151Q301 162 290 162Z',orange,ink,3)+
        path('M1 57L4 48Q10 36 37 35H260Q284 35 291 55Z',cream,ink,3)+
        path('M7 64H217V124H7Z',cream)+windows+
        path('M223 61H279Q288 64 289 76L293 114Q269 120 223 117Z',glass,ink,3)+
        path('M243 65H266L227 111V90Z M261 108L288 80L288 88L267 110Z','#7895a2')+
        path('M257 61L259 117M217 62L219 158','none',ink,4)+
        path('M5 131H300M10 138H214','none',cream,4)+
        path('M235 141H249M277 139H291','none','#fff5bc',7)+
        path('M247 49H272','none',ink,7)+
        '<circle cx="261" cy="129" r="12" fill="#fff0b1" stroke="#f57832" stroke-width="2"/>'+star(261,129,12,.49,orange,'#ffe7c1'))+
      path('M60 109V211M39 109L108 105V154L40 157Z','#ffedbd',ink,4)+
      path('M49 120H95 M47 139L95 137L88 131M68 127L62 148','none','#ac442d',3)+
      path('M33 217Q58 160 101 160L91 191Q120 172 154 177L122 206Q150 197 177 204L179 228H4Z M440 230Q459 202 496 186L499 211Q518 183 547 173L546 236Z','#65382f')+
      path('M29 218L68 192M119 195L92 218M489 213L466 225','none','#f98a42',3)+
      star(46,66,-15,.68,'none','#fff9dc')+spark(29,93,.46)+spark(385,16,.71)+
      path('M240 19q10-4 19 6q2-11 16-11M270 37q9-5 15 4q7-9 16-8','none','#984729',2.5));
  }
  function atlas(){
    const folds=['M-2 62 130 286 251 62Z M242 507 365 286 502 508Z M365 286 501 63 622 286Z',
      'M130 286 251 62 365 286Z M365 286 622 286 503 508Z M251 62 365 286 506 62Z'];
    return svg('atlas','650 550',path(folds[0],'#00b6df')+path(folds[1],'#73e1dc')+
      path('M-5 62H499L616 287H128L-5 62M250 63L498 510H244L502 63M130 287L250 65','none','#fffed0',2)+
      Array.from({length:9},(_,n)=>at('translate('+(n*4)+' '+n*9+')',
        path('M11 111Q119 158 147 99T318 113Q384 153 336 205T418 376T571 419','none','#fff',1.2))).join('')+
      '<path stroke="#fff" stroke-width="6" stroke-dasharray="8 9" fill="none" d="M28 407 Q53 278 165 310T247 203Q228 112 373 136T570 39"/>'+
      star(167,310,12,1.3,'#ff9926','#fff')+wheel(368,132,1.1)+note(48,395,22,.75,'#ffbd29')+
      star(263,39,20,1,'none','#ff901c')+star(482,402,14,1.2,'#ffb124','#fff'));
  }

  function trail(){
    return svg('route','504 120',
      path('M64 82L109 5L148 84L190 11L233 85ZM238 39L283 114L322 39L365 114L408 39ZM400 18L445 93L488 18Z','#8bdce0')+
      path('M109 5L190 11L148 84ZM190 11L233 85L279 11ZM321 39L366 114L408 39Z','#44bfdf')+
      path('M-5 93Q88 51 109 84C168 159 170-14 243 49S331 91 370 49Q400 9 498 15','none','#0f83c1',2.6)+
      '<path d="M-5 67Q75 37 120 84T234 82Q272 46 306 58T389 75Q444 52 504 50" stroke="#fff" stroke-width="3" stroke-dasharray="5 8" fill="none"/>'+
      wheel(211,46,.67)+note(384,59,-16,.73,'#ff9c33')+star(300,82,10,.81,'#ffb645','#fff')+
      spark(84,37,1.1,'#ffc824')+spark(327,21,.8,'#2196da')+spark(457,90,1,'#f48633'));
  }
  function symbol(name){
    return '<span class="letter-icon" aria-hidden="true">'+icon(name,19)+'</span>';
  }
  // Populate only decorative siblings. The live console owns and replaces its own data regions.
  function decorate(){
    if(document.documentElement.dataset.skin!=='letter')return;
    const page=document.getElementById('page');
    if(!page)return;
    const home=page.querySelector('.portal-hero');
    if(home&&!home.querySelector('.letter-sky')){
      home.insertAdjacentHTML('afterbegin',sky()+flight());
      home.querySelector('.hero-copy:has(.hero-actions) h2')?.insertAdjacentHTML('afterbegin',lettering());
    }
    const place=page.querySelector('.location-pane');
    if(place&&!place.querySelector('.letter-station'))place.insertAdjacentHTML('afterbegin',station());
    if(['control','analysis','migration'].includes(page.dataset.current)&&!document.querySelector('.letter-atlas')){
      document.body.insertAdjacentHTML('afterbegin',atlas());
    }
    const tabs=page.querySelector(':scope>.choices:has([data-analysis])');
    if(tabs&&!tabs.querySelector('.letter-route'))tabs.insertAdjacentHTML('beforeend',trail());
    const title=page.querySelector('.ib-heading h2');
    if(title&&!title.querySelector('.letter-icon'))title.insertAdjacentHTML('afterbegin',symbol('inbox'));
  }
  let flip;
  function turn(control){
    const knob=control?.querySelector('.theme-knob');
    const button=knob?.offsetWidth?knob:control?.querySelector(control.getAttribute('aria-pressed')==='true'?'svg:first-of-type':'svg:last-of-type');
    if(!button?.animate)return;
    flip?.cancel();
    flip=button.animate([{scale:'.65',rotate:'-22deg'},{scale:'1.1',rotate:'9deg',offset:.65},{scale:'1',rotate:'0deg'}],
      {duration:360,easing:'cubic-bezier(.18,.78,.24,1)'});
  }
  window.StardustLetter=Object.freeze({icon,decorate,turn,trail,symbol});
})();
