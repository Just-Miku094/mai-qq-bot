'use strict';

// 江之岛海岸。所有形状和配色在本地绘制，随机序列固定，重绘时位置不变。
(() => {
  let renderNumber = 0;
  const colors = {
    daylight:['#8381e0','#b4bfef','#ffe4cd','#fff8cb','#ffebb1','#aec3e5','#728dcf','#345a9f','#fff3e7','#decaea','#767eb4','#313e76','#3e5389','#6579ac','#283764','#adb5de'],
    morning: ['#76c7f5', '#bae8fe', '#ffedd5', '#ffa885', '#ffdbb1', '#83dce4', '#37aacd', '#1877ad', '#f6ffff', '#ffecda', '#569ab2', '#195777', '#277b79', '#3f9e84', '#194962', '#96cfdf'],
    evening: ['#8e91d1', '#ffb596', '#ffe7a8', '#fff8bb', '#fff7d6', '#e8a697', '#977bb2', '#394689', '#ffe0c1', '#ffab9a', '#916e9b', '#46436e', '#5c5781', '#9d7588', '#22294d', '#ba99b2'],
    night:   ['#102a55', '#284781', '#889ec9', '#fff9de', '#e2eeff', '#5f92c5', '#235588', '#152d59', '#85a2ce', '#526ca8', '#385585', '#203b60', '#1c4362', '#25546e', '#112749', '#5979a8']
  };
  window.drawStardustCoast = function drawStardustCoast(time = 'morning') {
    // Only the cover takes the palette. The separate coast view keeps its time of day.
    const cover=time==='daylight';
    if(cover && document.documentElement.dataset.theme==='dark')time='night';
    const base=colors[time]||colors.morning;
    const [high, middle, low, sun, glow, farWater, sea, nearWater, mist, cloudShade, hill, rock, pine, leaf, dark, ridge] =
      cover?base.map((value,i)=>'var(--coast-'+i+','+value+')'):base;
    const stars = time === 'night';
    const noon = time === 'morning';
    const gold = stars ? '#ffe9ab' : '#ffca8e';
    const cream = stars ? '#8caac4' : '#fff6e0';
    const sunY = stars ? 99 : noon ? 122 : 164;
    const uid = 'c' + (++renderNumber) + '-';
    let seed = 572;
    const rng = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296);
    const range = (lo, hi) => Math.round(lo + rng() * (hi-lo));
    const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('');
    const id = key => uid + key;
    const url = key => 'url(#' + id(key) + ')';
    const use = (key,x,y,k=1) => `<use href="#${id(key)}" transform="translate(${x} ${y}) scale(${k})"/>`;
    const gradient = (name,layers,dir='x1="0" x2="0" y1="0" y2="1"') =>
      `<linearGradient id="${id(name)}" ${dir}>${layers.map(([part,fill,alpha=1]) =>
        `<stop offset="${part}" stop-color="${fill}" stop-opacity="${alpha}"/>`).join('')}</linearGradient>`;
    const cone = (x,y,k,c=dark) => `<g transform="translate(${x} ${y}) scale(${k})" fill="${c}">
      <path d="M-1 1 L0 -36 L1 1 Z M0 -40 L-5 -27 L-3 -28 L-8 -19 L-5 -20 L-10 -11 L-6 -12 L-12 -3 L1 -6 L10 -3 L7 -8 L12 -7 L6 -16 L9 -15 L3 -26 L6 -25 Z"/></g>`;
    const shrub = (x,y,k,c) => `<path fill="${c}" transform="translate(${x} ${y}) scale(${k})" d="M-21 2 Q-24 -4 -17 -6 Q-20 -13 -12 -13 Q-10 -19 -5 -15 Q-2 -23 4 -19 Q12 -21 12 -14 Q19 -13 17 -8 Q24 -5 22 2 Z"/>`;
    const shack = (x,y,k,wall,roof) => `<g transform="translate(${x} ${y}) scale(${k})">
      <path fill="${wall}" d="M0 -11 L6 -17 L12 -11 V0 H0Z"/>
      <path fill="${stars ? rock : '#d5dfd9'}" d="M12 -11 H30 V0 H12Z"/>
      <path fill="${roof}" d="M-3 -10 L5 -18 L24 -18 L33 -10 L12 -10 L5 -16 L0 -10Z"/>
      <path fill="${stars?gold:dark}" opacity=".8" d="M4 -8 H7 V-4 H4Z M15 -8 H17 V-4 H15Z M21 -8 H25 V-4 H21Z"/>
    </g>`;
    const cottages = (n,x,y,dx,slope=0,start=.55) =>
      repeat(n,i=>shack(x+i*dx, y+range(-3,3)+i*slope, +(start+rng()*.26).toFixed(2),
        [cream,stars?hill:'#f8e0bf',stars?ridge:'#e7eef4'][i%3],
        [stars?dark:'#c86b53',rock,stars?hill:'#eb986b',dark][i%4]));
    const sparkles = repeat(90,i=>{
      const y=range(199,326), x=range(632,1260);
      return `M${x} ${y}h${range(3,30)}${i%5===0?'m4 0h4':''}`;
    });
    const tide = repeat(28,i=>{
      const y=199+i*5;
      const d=repeat(6,()=>`M${range(20,1240)} ${y+range(-2,2)}q${range(10,24)} -1 ${range(28,110)} 0`);
      return `<path d="${d}" stroke="${i%3?mist:dark}" stroke-width="${(i*.065+.5).toFixed(1)}" opacity=".${range(11,36)}"/>`;
    });
    const sunPatch = repeat(43,i=>{
      const x=800+range(-10-i,10+i), y=199+i*3, w=range(3,44+.6*i);
      return `M${x} ${y}h${w}m4 0h${range(1,10)}`;
    });
    return `<svg class="horizon" viewBox="0 0 1280 330" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
      <defs>
        ${gradient('sky', [[0,high],[.6,middle],[1,low]])}
        ${gradient('sea', [[0,farWater],[.48,sea],[1,nearWater]])}
        ${gradient('sail', [[0,cream],[1,stars?hill:'#b4d9e6']], 'x1="0" x2="1" y1="0" y2="0"')}
        ${gradient('lit', [[0,glow,.7],[1,glow,0]])}
        ${gradient('sun', [[0,sun],[1,glow]])}
        <radialGradient id="${id('halo')}"><stop stop-color="${glow}" stop-opacity=".92"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient>
        <radialGradient id="${id('shine')}"><stop stop-color="#fff2c6"/><stop offset="1" stop-color="#fff2c6" stop-opacity="0"/></radialGradient>
        <g id="${id('cloud')}" opacity=".83">
          <path fill="${mist}" d="M0 0 C8 -4 18 -11 35 -10 C31 -17 48 -24 57 -22 C55 -29 65 -37 79 -36 C86 -42 96 -42 101 -41 Q121 -73 158 -64 Q198 -73 209 -46 Q226 -53 237 -34 Q258 -36 267 -26 Q272 -33 291 -23 Q318 -25 342 -14 Q359 -10 391 -6 L307 -4 L339 -2 L250 -1 L288 1 L16 1Z"/>
          <path opacity=".6" fill="${cloudShade}" d="M9 0 Q35 -6 61 -7 L101 -9 L81 -11 Q95 -15 116 -14 Q137 -31 172 -22 Q172 -29 203 -26 Q211 -17 223 -17 Q247 -23 257 -14 Q278 -16 307 -11 L284 -8 L354 -6 L246 -5 L315 -2 L199 -1 L196 -4 L99 0Z"/>
          <path fill="${mist}" d="M51 6 L131 4 L112 7 L51 7Z M165 8 L265 4 L231 8 H184Z"/>
        </g>
        <g id="${id('bird')}"><path d="M-13 -3 Q-8 -6 -1 0 Q4 -10 14 -9 Q5 -6 -1 3 Q-7 -3 -13 -3 Z"/></g>
        <g id="${id('boat')}">
          <path d="M-24 0 H24 L16 6 H-11Z" fill="${dark}"/>
          <path d="M-27 0 H26 L22 2 H-24Z" fill="${cream}"/>
          <path d="M3 -2 V-56" stroke="${dark}" stroke-width="1.6"/>
          <path fill="${url('sail')}" d="M1 -4 H-23 Q-14 -19 1 -51Z"/>
          <path fill="${cream}" d="M6 -5 L22 -5 L5 -47 Q9 -19 6 -5Z"/>
          <path fill="#f27968" d="M3 -55 V-50 L-9 -53Z M1 -20 L-15 -20 L-18 -14 H1Z"/>
          <path d="M-28 6 H16 M28 6 H23 M-16 8 H29 M8 12 H16 M-14 11 H1" stroke="${mist}" stroke-width="2" stroke-linecap="round"/>
        </g>
        <g id="${id('glint')}" fill="${cream}"><path d="M0 -8 Q0 0 7 0 Q0 0 0 9 Q0 0 -8 0 Q0 0 0 -8Z"/></g>
      </defs>
      <rect width="1280" height="200" fill="${url('sky')}"/>
      <ellipse cx="819" cy="${sunY}" rx="258" ry="165" fill="${url('halo')}" opacity="${stars?.28:.78}"/>
      <circle cx="819" cy="${sunY}" r="${stars?27:noon?44:52}" fill="${url('sun')}"/>
      ${stars?repeat(80,i=>`<circle cx="${range(415,1260)}" cy="${range(9,141)}" r="${i%7?'.9':'1.6'}" opacity=".${range(38,98)}" fill="white"/>`):''}
      <g class="coast-clouds" opacity="${stars?.25:1}">
        ${use('cloud',144,80,1.4)}${use('cloud',438,103,.64)}
        ${use('cloud',720,48,.32)}${use('cloud',863,109,.37)}${use('cloud',1067,97,.85)}
        ${use('cloud',822,150,.46)}
      </g>
      <path fill="${mist}" opacity=".5" d="M967 45 L1094 41 L1062 44 L1039 46Z M670 153 L849 150 L807 154Z M648 63 L803 59 L751 63Z M789 172 L922 170 L891 172Z"/>
      <g>
        <path fill="${ridge}" d="M356 196 Q488 174 570 114 L602 88 L609 89 L618 86 L633 88 L642 86 Q704 152 826 193 L829 198 L358 198Z"/>
        <path fill="${hill}" opacity=".56" d="M442 196 Q508 180 598 94 L602 88 L609 89 L619 87 L597 116 L609 112 L587 135 L590 125 L556 155 L634 123 L601 151 L602 165 L715 191 L797 198Z"/>
        <path fill="${stars?'#b2cee8':'#fff7e8'}" d="M550 128 L602 88 L609 89 L618 86 L633 88 L642 86 L679 122 L657 109 L668 123 L647 108 L653 121 L637 103 L645 122 L633 108 L629 118 L625 112 L608 126 L617 108 L598 123 L609 104 L579 125 L583 116Z"/>
        <path fill="${mist}" opacity=".72" d="M429 145 L589 139 L644 141 L613 144 L647 145 L618 147 L516 148Z M643 131 L771 130 L743 132 L661 133Z"/>
      </g>
      <path fill="${ridge}" d="M0 171 Q154 132 264 168 T571 174 L619 166 L642 170 L653 167 L699 173 L755 193 L815 191 L862 195 L930 172 L940 175 Q968 161 1003 172 L1280 163 V208 H0Z" opacity=".89"/>
      <path fill="${hill}" opacity=".6" d="M0 173 Q310 111 523 185 L585 174 L675 192 L731 197 H0Z M831 197 L920 180 L944 179 L953 180 L975 171 L999 174 L1155 137 L1280 160 L1280 202Z"/>
      <path stroke="${cream}" d="M0 198 L1280 198" stroke-width="2"/>
      <rect y="199" width="1280" height="132" fill="${url('sea')}"/>
      <path fill="${url('lit')}" d="M783 199 H868 L944 330 H679Z"/>
      <g stroke-linecap="round">${tide}</g>
      <path class="coast-current" fill="none" d="${sparkles}" stroke="${mist}" stroke-width="1.45" opacity=".64"/>
      <path d="${sunPatch}" stroke="${stars?mist:'#fffde3'}" stroke-width="1.8" stroke-linecap="round" opacity=".8" class="coast-foam"/>
      <g class="coast-waterlights">
        ${use('glint',879,257,.9)}${use('glint',854,284,1.4)}${use('glint',645,286,1.3)}
        ${use('glint',682,231,.6)}${use('glint',979,287,.77)}${use('glint',754,301,.52)}
      </g>
      <path d="M910 214 L926 181 Q936 179 949 162 Q971 162 984 158 Q988 145 1009 149 Q1030 126 1069 135 Q1101 129 1149 158 L1188 162 L1214 182 L1280 185 V213Z" fill="${rock}"/>
      <g>${repeat(37,i=>{
        const x=919+i*9;
        const y=186-Math.round(Math.sin(i/37*Math.PI)*40)+range(-5,5);
        return shrub(x,y,(range(47,87)/100),[pine,rock,leaf][i%3]);
      })}</g>
      <g transform="translate(1062 146)">
        <path fill="${cream}" d="M-7 -66 H7 L9 0 H-9Z"/>
        <path fill="${hill}" d="M2 -66 H6 L8 0 H2Z"/>
        <g stroke="${cream}" stroke-width="2">
          <path d="M-21 0 L-9 -61 M21 0 L9 -61 M-16 -5 L-10 -57 M14 0 L11 -56"/>
          <path d="M-22 -4 L17 -19 L-14 -31 L12 -42 L-10 -53 M22 -4 L-17 -19 L14 -31 L-12 -42 L10 -53" stroke-width="1.5"/>
        </g>
        <path d="M-13 -50 H14 M-15 -39 H16 M-17 -26 H18 M-20 -12 H19" stroke="${cream}" stroke-width="1.3"/>
        <path fill="${rock}" d="M-12 -56 L-19 -72 L-22 -73 L-22 -77 L-14 -79 L-6 -85 L6 -85 L15 -79 L22 -77 L22 -73 L18 -72 L12 -56Z"/>
        <path d="M-16 -63 H17 L12 -57 H-12Z" fill="${cream}"/>
        <path d="M-19 -72 H19 L16 -64 H-16Z" fill="${stars?gold:'#b2eaf3'}"/>
        <path d="M-14 -72 V-63 M-9 -72 V-63 M-4 -72 V-63 M2 -72 V-63 M7 -72 V-63 M12 -72 V-63" stroke="${rock}" stroke-width="1"/>
        <path fill="${cream}" d="M-24 -72 V-76 L-13 -79 L-5 -84 L5 -84 L13 -79 L24 -76 V-72Z M-18 -62 H18 V-59 H-18Z M-4 -82 V-89 H4 V-82Z"/>
        <path d="M0 -89 V-108 M-5 -93 H5" stroke="${dark}" stroke-width="1.4"/>
        <circle cx="0" cy="-94" r="4.2" fill="${stars?gold:'#f58052'}"/>
        <circle cx="0" cy="-94" r="${stars?42:20}" class="coast-lamp" fill="${url('shine')}"/>
      </g>
      ${repeat(13,i=>cone(954+15*i,range(162,181),range(52,95)/100,i%2?pine:rock))}
      <path fill="${pine}" d="M892 215 L920 193 L956 173 L982 175 L1009 170 L1016 143 L1028 142 L1044 151 L1054 140 L1089 148 L1106 140 L1113 144 L1142 147 L1152 165 L1161 163 L1197 194 L1280 199 V218Z"/>
      ${repeat(42,i=>shrub(904+8*i,194-Math.round(Math.sin(i/40*Math.PI)*42)+range(-2,8),range(48,96)/100,[leaf,pine,rock,pine][i%4]))}
      ${cottages(6,994,177,18,-1,.59)}${cottages(6,1115,174,14,3,.5)}
      ${repeat(28,i=>shrub(952+10*i,191+range(-6,6),range(66,116)/100,[rock,pine,leaf][i%3]))}
      ${cottages(6,923,201,21,-1)}${cottages(10,1054,196,20,1,.74)}
      <path fill="${rock}" d="M905 203 L976 186 L990 197 L1011 193 L1021 199 L1032 194 L1049 188 L1079 186 L1107 193 L1123 191 L1121 198 L1158 201 L1276 193 L1280 222 L928 214Z"/>
      ${repeat(9,i=>cone(952+range(0,187),range(198,207),range(48,86)/100,i%2?rock:pine))}
      ${cottages(12,1001,211,21,0,.79)}
      <path fill="${dark}" d="M876 218 L888 213 L899 195 L918 187 L936 197 L950 191 L969 202 L983 199 L1005 211 L1280 210 V225 H884Z"/>
      <path fill="${pine}" d="M872 216 L884 209 L896 207 L904 190 L919 186 L931 191 L944 185 L957 193 L972 198 L986 194 L996 202 L1004 209 L996 209 L970 206 L963 208 L955 213 L922 206 L913 214Z"/>
      ${repeat(11,i=>shrub(902+i*10,200+range(-6,7),range(28,74)/100,i%2?pine:leaf))}
      <path stroke="${cream}" stroke-width="2.2" stroke-linecap="round" d="M879 224 H894 L914 225 H998 M890 228 H917 M943 228 H958 M954 232 H977"/>
      <path stroke="${dark}" stroke-width="4" opacity=".28" stroke-linecap="round" d="M914 231 H991 M977 226 H1070 M994 235 H1154 M1022 244 H1110 M1182 254 H1260 M1192 260 H1237 M1111 238 H1248"/>
      <g>
        ${repeat(11,i=>{
          const x=1008+12*i+1.35*i*i,y=213+.088*(x-1008);
          return `<path fill="${rock}" d="M${x} ${y}l${2+i*.6} 0v${12+3*i}h-${2+i*.6}Z"/>`;
        })}
        <path d="M992 211 L1285 239 L1285 248 L992 215Z" fill="${rock}"/>
        <path d="M992 210 L1285 234 L1285 240 L992 213Z" fill="${cream}"/>
        <path d="M992 208 L1280 226 M992 210 L1280 231" stroke="${cream}" stroke-width="1.2"/>
        <path d="M998 210 L1285 234 M1103 213 V220 M1126 215 V223 M1154 217 V225 M1187 219 V228 M1224 222 V231 M1263 225 V234" stroke="${cream}" stroke-width="2"/>
        ${repeat(4,i=>`<path d="M${1102+48*i} ${220+i*4}v-${15+i*5}q0 -4 ${-4-i} -4" stroke="${rock}" stroke-width="${1+i*.4}"/><circle cx="${1098+47*i}" cy="${201-i}" r="${1.8+.5*i}" fill="${gold}"/>`)}
      </g>
      <g class="coast-boat">${use('boat',710,257,.84)}</g>
      ${use('boat',887,209,.29)}${use('boat',603,224,.33)}
      <g fill="${dark}" opacity=".78" class="coast-birds">${use('bird',746,82,.78)}${use('bird',726,69,.51)}${use('bird',717,90,.42)}${use('bird',943,66,.87)}${use('bird',966,53,.47)}</g>
      <path fill="${dark}" d="M1034 330 Q1096 295 1153 312 L1211 279 L1240 287 L1273 260 L1280 267 V330Z"/>
      ${repeat(13,i=>shrub(1066+i*19,338-i*5+range(-8,5),range(62,138)/100,[pine,rock,dark][i%3]))}
      ${repeat(8,i=>cone(1148+18*i,335-5*i,range(74,170)/100,dark))}
      <g fill="${stars?gold:'#f2967c'}">${repeat(12,i=>`<circle cx="${range(1203,1278)}" cy="${range(300,328)}" r="${range(1,3)}"/>`)}</g>
    </svg>`;
  };
})();
