import type { CharacterAppearance } from '@extalia/core';
import { memo, useId } from 'react';
import { SYMBOL_GRADIENT, SYMBOL_PATH, WORDMARK_PATH } from '../branding/identity';
import { Portrait } from './overlay/AgentPortrait';
import { portraitModel } from './overlay/portrait';
import type { OfficeAgent } from './presence';
import { useLookVersion } from './scene/avatars/useLookVersion';

// Two rows along the studio's fixed axes (+1,.44) and (-1,.44). The same
// viewBox positions both the illustrated workstations and native hit targets.
export const DESKS = [
  [445, 281], [593, 346], [243, 370], [391, 435], [741, 411], [539, 500],
] as const;

/** The room is shared by all desks. No scene engine, textures or frame loop. */
export const Studio = memo(function Studio() {
  const id = useId();
  return <svg className="office-studio-room" viewBox="0 0 1000 610" aria-hidden="true">
    <defs>
      <linearGradient id={id + 'sign'} x1="0" x2="0" y1="1" y2="0">
        {SYMBOL_GRADIENT.map(([offset, color]) => <stop key={offset} offset={offset} stopColor={color} />)}
      </linearGradient>
      <linearGradient id={id + 'sky'} x2="0" y2="1">
        <stop stopColor="var(--sky)" /><stop offset="1" stopColor="var(--horizon)" />
      </linearGradient>
      <pattern id={id + 'tile'} width="60" height="60" patternUnits="userSpaceOnUse">
        <path d="M0 60V0H60" fill="none" stroke="var(--grout)" strokeWidth="2" />
      </pattern>
      <g id={id + 'plant'}>
        <ellipse cy="1" rx="25" ry="10" fill="#152742" opacity=".18"/>
        <path d="M-20-32h40L15 0Q0 11-15 0Z" fill="#dbe6ee"/>
        <path d="M0-32h20L15 0Q8 5 0 5Z" fill="#99b3c5"/>
        <ellipse cy="-32" rx="20" ry="9" fill="#425365" stroke="#faf8eb" strokeWidth="4" />
        <path d="M0-30Q-33-44-29-76Q-4-73 0-30M0-30Q1-62 35-67Q39-42 0-30" fill="#198872" />
        <path d="M0-30Q-23-82 10-98Q31-69 0-30" fill="#42b685"/>
        <path d="M0-30L8-88M0-30L-24-67M0-30L26-60" stroke="#97d987" strokeWidth="2" fill="none" />
      </g>
    </defs>

    {/* Slab and tiles */}
    <path fill="#21334f" opacity=".14" d="M12 380l488-215 488 215-488 223Z" />
    <path fill="#94a9c1" d="M20 365v17l480 211 480-211v-17Z" />
    <path fill="#5b7395" d="M500 576v17l480-211v-17Z" />
    <g transform="matrix(1 .44 -1 .44 500 154)">
      <rect width="480" height="480" fill="var(--floor)" />
      <rect width="480" height="480" fill={`url(#${id}tile)`} />
      <path d="M24 0h72L60 225H0v-60ZM114 0h72l-36 225H78ZM204 0h72l-36 225h-72Z" fill="var(--sunlight)" />
      <rect x="56" y="88" width="396" height="124" rx="10" fill="var(--rug)" />
      <rect x="56" y="290" width="396" height="124" rx="10" fill="var(--rug)" />
    </g>

    {/* Back walls and shared shelving */}
    <path fill="var(--trim)" d="M8 216L500 0l492 216v144l-12 6-480-212L20 366l-12-6Z" />
    <g transform="matrix(1 -.44 0 1 20 221)">
      <rect width="480" height="144" fill="var(--wall-left)" />
      <rect y="136" width="480" height="8" fill="var(--trim)" />
      <rect x="218" width="242" height="144" fill="#183655" />
      <path d={SYMBOL_PATH} transform="translate(231 17) scale(29)" fill={`url(#${id}sign)`} />
      <path d={WORDMARK_PATH} transform="translate(282 17) scale(26)" fill="#f5fbff" fillRule="evenodd" />
      <path d="M239 119h191" stroke="#4f9fbd" strokeWidth="3" />
      <rect x="29" y="17" width="161" height="116" rx="3" fill="#936549" stroke="#eab886" strokeWidth="8" />
      {[23, 62, 100].map((y, i) => <g key={y} transform={`translate(32 ${y})`}>
        <path d="M0 31h154" stroke="#edbf8e" strokeWidth="5" />
        {['#ffc36c', '#76cbc2', '#e5f1ef', '#4781a0', '#ed8260', '#76cbc2', '#ece2cd', '#4b6782'].map((color, n) =>
          <rect key={n} x={n * 11 + (i % 2 ? 52 : 4)} y={5 * (n % 3)} width="9" height={29 - 5 * (n % 3)} fill={color} />)}
      </g>)}
    </g>

    {/* One continuous city view behind window mullions */}
    <g transform="matrix(1 .44 0 1 500 10)">
      <rect width="480" height="144" fill="var(--wall-right)" />
      <rect x="20" y="18" width="440" height="102" fill={`url(#${id}sky)`} />
      <circle cx="357" cy="45" r="17" fill="#fff4c4" />
      <path fill="var(--city)" d="M20 76h26V55h36v31h38V73h64V34h44v43h47V56h33v31h62V70h20V53h40v35h30v32H20Z" />
      <path stroke="var(--horizon)" strokeWidth="7" strokeDasharray="4 10" d="M60 64v48m9-48v48m127-66v68m17-68v68m74-50v50m120-52v50" />
      <path d="M20 18h440v102H20ZM93 18v102m73-102v102m74-102v102m74-102v102m73-102v102" fill="none" stroke="var(--trim)" strokeWidth="7" />
      <path d="M11 124h458" stroke="var(--wall-left)" strokeWidth="7" />
      <path d="M0 140h480" stroke="var(--trim)" strokeWidth="8" />
    </g>

    {/* Credenza, planters and an upholstered bench */}
    <path fill="#9d6e55" d="M255 245l181-80 26 12v41l-181 80-26-12Z"/>
    <path fill="#e9aa76" d="M281 257l181-80v41l-181 80Z"/>
    <path fill="#ffdaa2" d="M255 245l181-80 26 12-181 80Z"/>
    <path stroke="#b97e58" strokeWidth="3" d="M343 230v40m60-67v40"/>
    <use href={'#' + id + 'plant'} transform="translate(103 360) scale(1.2)" />
    <use href={'#' + id + 'plant'} transform="translate(303 231) scale(.64)" />
    <use href={'#' + id + 'plant'} transform="translate(912 365) scale(1.2)" />
    <g transform="translate(318 485) scale(.70)">
      <path d="M-51-41l114 50 45-20 1 30-46 20-114-49Z" fill="#1d707f" />
      <path d="M-51-41l45-20L108-11 63 9Z" fill="#63c5bb" />
      <path d="M-51-41v-26L63-17V9Z" fill="#309c9c" />
      <path d="M-51-67l13-6L76-23 63-17Z" fill="#97e0cb" />
      <path d="M63-17l13-6V4L63 9Z" fill="#258181" />
      <path d="M6-41v24l45-19" fill="none" stroke="#258181" strokeWidth="2" />
    </g>
    <use href={'#' + id + 'plant'} transform="translate(449 539) scale(.65)" />
  </svg>;
});

export const Workstation = memo(function Workstation({ agent, appearance }: { agent: OfficeAgent | undefined; appearance: CharacterAppearance | undefined }) {
  useLookVersion();
  const person = agent && agent.status !== 'offline' ? portraitModel(agent.id, appearance, agent.look) : undefined;
  return <svg viewBox="-85 -108 170 162" aria-hidden="true">
    <path fill="#12304c" opacity=".2" d="M-82 3l69-30L81 14 12 45Z"/>
    {/* Task chair and seated character, using the board's saved appearance. */}
    <path d="M-43-32v23m-19 3 19-6 20 7" stroke="#354c65" strokeWidth="5" strokeLinecap="round" fill="none" />
    <rect x="-72" y="-71" width="50" height="49" rx="13" fill="#33495f" stroke="#617991" strokeWidth="4" />
    {person && <svg x="-75" y="-108" width="69" height="79"><Portrait model={person} /></svg>}
    <path d="M-65-16V7M12 16v25M66-10v26" stroke="#3a4c63" strokeWidth="7" />
    <path d="M-76-20l60-26L77-5v7L17 28-76-13Z" fill="#986646" />
    <path d="M-76-20l60-26L77-5 17 21Z" fill="#ffcf98" />
    <path d="M-36-16l34-15 17 8-34 15Z" fill="#466075" />
    <path d="M-30-16l28-12m-22 15 28-12" stroke="#abbecd" strokeWidth="1.5" />
    {person && <g strokeLinecap="round" strokeWidth="10" fill="none">
      <path stroke={person.garment} d="M-57-42l-3 17 23 9M-23-42l10 10" />
      <path stroke={person.skin} d="M-36-16l7 1m17-16 5 2" />
    </g>}
    <path d="M10-10l16-7 13 6-16 7Z" fill="#3c526a" />
    <path d="M25-14v-18" stroke="#33495f" strokeWidth="6" />
    <g transform="matrix(1 -.44 0 1 0 -51)">
      <rect x="-3" y="-3" width="54" height="34" rx="4" fill="#95a9bb" />
      <rect width="54" height="34" rx="4" fill="#2d435f" />
      <path d={SYMBOL_PATH} transform="translate(20 12) scale(9)" fill={person ? 'var(--desk-status)' : '#627990'} />
      <circle cx="47" cy="28" r="2" fill={person ? 'var(--desk-status)' : '#627990'} />
    </g>
    <path d="M-9 1h-5a4 4 0 0 0 0 8h5" stroke="#fff" fill="none" strokeWidth="3" />
    <path d="M-10-2H4v12q-7 5-14 0Z" fill="#f1f8fb" />
    <ellipse cx="-3" cy="-2" rx="7" ry="3" fill="#78523f" stroke="#fff" strokeWidth="2" />
  </svg>;
});
