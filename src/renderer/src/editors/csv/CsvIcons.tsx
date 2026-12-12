interface IconProps {
  size?: number;
}

const defaultSize = 14;

export function CsvSearchIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="7.25" cy="7.25" r="4.5" />
      <path d="m10.75 10.75 2.75 2.75" />
    </svg>
  );
}

export function CsvClearIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
    </svg>
  );
}

export function CsvSortAscIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M8 12.5v-9M4.75 6.75 8 3.5l3.25 3.25" />
    </svg>
  );
}

export function CsvSortDescIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M8 3.5v9M4.75 9.25 8 12.5l3.25-3.25" />
    </svg>
  );
}

export function CsvHeaderRowIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <path d="M2.25 6.25h11.5" />
      <path d="M6.25 6.25v7" />
      <path d="M10 6.25v7" />
      <path d="M4.5 4.5h7" />
    </svg>
  );
}

export function CsvWrapIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2.5 4h11" />
      <path d="M2.5 8h8.5a2 2 0 1 1 0 4H8.5" />
      <path d="m10 10.5-1.75 1.5L10 13.5" />
      <path d="M2.5 12h3.5" />
    </svg>
  );
}

export function CsvAddRowIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="5" rx="1.25" />
      <path d="M6.25 2.75v5M10 2.75v5" />
      <path d="M8 10v4M6 12h4" />
    </svg>
  );
}

export function CsvAddColIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="5" height="10.5" rx="1.25" />
      <path d="M2.25 6.25h5M2.25 9.75h5" />
      <path d="M11.75 6v4M9.75 8h4" />
    </svg>
  );
}
