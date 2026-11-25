// Small stroke icons for the viewer (currentColor, so they follow the theme).
import type { ReactNode } from 'react';

function Svg({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const DownloadIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M12 4v11" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 20h14" />
  </Svg>
);

export const CloseIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M6 6l12 12" />
    <path d="M18 6 6 18" />
  </Svg>
);

export const PrevIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="m15 5-7 7 7 7" />
  </Svg>
);

export const NextIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="m9 5 7 7-7 7" />
  </Svg>
);

export const ExpandIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M14 4h6v6" />
    <path d="M10 20H4v-6" />
    <path d="m20 4-7 7" />
    <path d="m4 20 7-7" />
  </Svg>
);

export const UndoIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10a6 6 0 0 1 0 12h-3" />
  </Svg>
);

export const LayersIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="m12 3 9 5-9 5-9-5 9-5Z" />
    <path d="m3 13 9 5 9-5" />
  </Svg>
);

export const ColumnsIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M12 4v16" />
  </Svg>
);
