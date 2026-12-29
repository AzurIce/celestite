import type { VaultPresetIcon } from "@shared/ipc";

interface IconProps {
  size?: number;
}

const defaultSize = 15;

export function SidebarLeftIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.75" />
      <path d="M5.75 2.5v11" />
    </svg>
  );
}

export function SidebarRightIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.75" />
      <path d="M10.25 2.5v11" />
    </svg>
  );
}

export function FilesRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2.75 4.75a1.5 1.5 0 0 1 1.5-1.5h3.15l1.6 1.75h4.75a1.5 1.5 0 0 1 1.5 1.5v6.75a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5v-8.5Z" />
    </svg>
  );
}

export function ProblemsRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="9" cy="9" r="6.25" />
      <path d="M9 5.75v3.75" />
      <circle cx="9" cy="12.35" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function OutlineRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.5 4.75h11" />
      <path d="M6.25 9h8.25" />
      <path d="M6.25 13.25h6.5" />
      <circle cx="3.75" cy="9" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="3.75" cy="13.25" r="0.7" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ReferencesRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M7.6 10.4a3.1 3.1 0 0 0 4.38.12l2.15-2.15a3.1 3.1 0 0 0-4.38-4.38L8.5 5.22" />
      <path d="M10.4 7.6a3.1 3.1 0 0 0-4.38-.12L3.87 9.63a3.1 3.1 0 1 0 4.38 4.38l1.23-1.23" />
    </svg>
  );
}

export function OrcaBotRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.25 4.75a1.75 1.75 0 0 1 1.75-1.75h8a1.75 1.75 0 0 1 1.75 1.75v6.25a1.75 1.75 0 0 1-1.75 1.75H7.5L4.25 15.25v-2.5H5a1.75 1.75 0 0 1-1.75-1.75v-6.25Z" />
      <circle cx="7.25" cy="7.85" r="0.65" fill="currentColor" stroke="none" />
      <circle cx="10.75" cy="7.85" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IrInspectorRailIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="3" width="4.5" height="3.25" rx="0.9" />
      <rect x="10.5" y="7.35" width="4.5" height="3.25" rx="0.9" />
      <rect x="10.5" y="12.25" width="4.5" height="3.25" rx="0.9" />
      <path d="M5.25 6.25v7.6h5.25" />
      <path d="M5.25 9h5.25" />
    </svg>
  );
}

export function RemoteServerIcon(props: IconProps) {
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
      <circle cx="8" cy="8" r="5.75" />
      <path d="M2.5 8h11" />
      <path d="M8 2.25a8.5 8.5 0 0 1 2.25 5.75A8.5 8.5 0 0 1 8 13.75 8.5 8.5 0 0 1 5.75 8 8.5 8.5 0 0 1 8 2.25Z" />
    </svg>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6.5 3.5H3.75a1 1 0 0 0-1 1v7.75a1 1 0 0 0 1 1h7.75a1 1 0 0 0 1-1V9.5" />
      <path d="M9.5 2.75h3.75V6.5" />
      <path d="M7.25 8.75 13.25 2.75" />
    </svg>
  );
}

export function FilePlusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M9.25 2.25H4.25a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V5.75L9.25 2.25Z" />
      <path d="M9 2.25v3.5h3.5" />
      <path d="M8 8v3.5M6.25 9.75h3.5" />
    </svg>
  );
}

export function FolderPlusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2.25 4.25a1 1 0 0 1 1-1h2.9l1.35 1.5h5.25a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-7.5Z" />
      <path d="M8 7.5v3M6.5 9h3" />
    </svg>
  );
}

export function CollapseAllIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4.5 4 8 6.75 11.5 4" />
      <path d="M4.5 12 8 9.25 11.5 12" />
    </svg>
  );
}

export function ChevronsDownUpIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M5 2.5 8 5.5 11 2.5" />
      <path d="M3.25 8h9.5" />
      <path d="M5 13.5 8 10.5 11 13.5" />
    </svg>
  );
}

export function ChevronsUpDownIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M5 5.75 8 2.75 11 5.75" />
      <path d="M5 10.25 8 13.25 11 10.25" />
    </svg>
  );
}

export function ListTreeIcon(props: IconProps) {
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
      <path d="M2.5 3.5h11" />
      <path d="M4.5 3.5v8.5h2.5" />
      <path d="M4.5 8h2.5" />
      <path d="M9 8h4.5" />
      <path d="M9 12h4.5" />
    </svg>
  );
}

export function ListViewIcon(props: IconProps) {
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
      <path d="M5.5 4h8" />
      <path d="M5.5 8h8" />
      <path d="M5.5 12h8" />
      <circle cx="3" cy="4" r="0.65" fill="currentColor" stroke="none" />
      <circle cx="3" cy="8" r="0.65" fill="currentColor" stroke="none" />
      <circle cx="3" cy="12" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
    </svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

export function FileIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4 2.25h5.25L12.5 5.5v8.25a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1z" />
      <path d="M9 2.25V5.75h3.5" />
    </svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.75" />
    </svg>
  );
}

export function FolderIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2.25 4.25a1 1 0 0 1 1-1h2.9l1.35 1.5h5.25a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1v-7.5Z" />
    </svg>
  );
}

export function ResetIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3.25 6.5A5 5 0 1 1 4.5 11.5" />
      <path d="M3 3.5v3h3" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

export function ImageIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="3" width="11.5" height="10" rx="1.6" />
      <circle cx="5.75" cy="6.25" r="1" fill="currentColor" stroke="none" />
      <path d="M3 11.25 6.25 8l2.5 2.5 2-2 2.5 2.75" />
    </svg>
  );
}

export function PinIcon(props: IconProps & { filled?: boolean }) {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill={props.filled ? "currentColor" : "none"}
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M9.75 2.5 13.5 6.25l-1.25 1.25-.75-.25-2.25 2.25.25 1.5-1 1-2.25-2.25L3 13l3.25-3.25-2.25-2.25 1-1 1.5.25L8.75 4.5l-.25-.75L9.75 2.5Z" />
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 12}
      height={props.size ?? 12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.3" />
      <path d="M10.5 5.5V3.75a1.25 1.25 0 0 0-1.25-1.25h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5" />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="7.25" cy="7.25" r="4.5" />
      <path d="m10.75 10.75 2.75 2.75" />
    </svg>
  );
}

export function ScopeIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="4.75" />
      <path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2" />
    </svg>
  );
}

export function ScopeTreeIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M3 3.5h10" />
      <path d="M5 3.5v8h2.5" />
      <path d="M5 7.5h2.5" />
      <path d="M9.5 7.5H13" />
      <path d="M9.5 11.5H13" />
    </svg>
  );
}

export function ScopePillsIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="5.25" width="5" height="5.5" rx="1.5" />
      <rect x="9" y="5.25" width="5" height="5.5" rx="1.5" />
    </svg>
  );
}

export function SplitRightIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.75" />
      <path d="M8 2.5v11" />
    </svg>
  );
}

export function FolderOpenIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2 12.25V4.25a1 1 0 0 1 1-1h2.85l1.35 1.5h5.05a1 1 0 0 1 1 1v1" />
      <path d="M2 12.25 3.45 7.5a1 1 0 0 1 .96-.75h9.15a.8.8 0 0 1 .76 1.04l-1.36 4.46a1 1 0 0 1-.95.7H2.9a.9.9 0 0 1-.9-.7Z" />
    </svg>
  );
}

export function VaultPresetIconGlyph(props: {
  name: VaultPresetIcon;
  size?: number;
}) {
  const s = () => props.size ?? 15;
  switch (props.name) {
    case "book":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M3 3.25A1.25 1.25 0 0 1 4.25 2H12.5v10.5H4.25A1.25 1.25 0 0 0 3 13.75V3.25Z" />
          <path d="M3 12.5v1A1.25 1.25 0 0 0 4.25 14.5H12.5" />
          <path d="M5.75 5.25h4.25" />
        </svg>
      );
    case "code":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M5.25 4.75 2.25 8l3 3.25" />
          <path d="M10.75 4.75 13.75 8l-3 3.25" />
          <path d="M9.1 3.5 6.9 12.5" />
        </svg>
      );
    case "crystal":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M8 1.75 12.75 6 8 14.25 3.25 6 8 1.75Z" />
          <path d="M3.25 6h9.5" />
          <path d="M8 1.75 6.15 6 8 14.25 9.85 6 8 1.75Z" />
        </svg>
      );
    case "layers":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M8 2.25 2.25 5.5 8 8.75 13.75 5.5 8 2.25Z" />
          <path d="M2.25 8.5 8 11.75 13.75 8.5" />
          <path d="M2.25 11.25 8 14.25 13.75 11.25" />
        </svg>
      );
    case "terminal":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="2" y="2.75" width="12" height="10.5" rx="1.75" />
          <path d="M4.75 6.25 7 8.25 4.75 10.25" />
          <path d="M8.5 10.25h2.75" />
        </svg>
      );
    case "compass":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="8" cy="8" r="5.75" />
          <path d="m10.35 5.65-1.35 3.35-3.35 1.35 1.35-3.35 3.35-1.35Z" />
        </svg>
      );
    case "gamepad":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M4.75 5h6.5a2.75 2.75 0 0 1 2.7 2.22l.55 2.86a1.75 1.75 0 0 1-3.1 1.4l-1.15-1.48h-4.5L4.6 11.48a1.75 1.75 0 0 1-3.1-1.4l.55-2.86A2.75 2.75 0 0 1 4.75 5Z" />
          <path d="M5 7v2M4 8h2" />
          <circle
            cx="10.6"
            cy="7.45"
            r="0.55"
            fill="currentColor"
            stroke="none"
          />
          <circle
            cx="11.85"
            cy="8.55"
            r="0.55"
            fill="currentColor"
            stroke="none"
          />
        </svg>
      );
    case "globe":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <circle cx="8" cy="8" r="5.75" />
          <ellipse cx="8" cy="8" rx="2.65" ry="5.75" />
          <path d="M2.5 8h11" />
        </svg>
      );
    case "database":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <ellipse cx="8" cy="4" rx="4.75" ry="1.85" />
          <path d="M3.25 4v8c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85V4" />
          <path d="M3.25 8c0 1.02 2.13 1.85 4.75 1.85S12.75 9.02 12.75 8" />
        </svg>
      );
    case "cpu":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="4.5" y="4.5" width="7" height="7" rx="1.25" />
          <rect x="6.75" y="6.75" width="2.5" height="2.5" rx="0.4" />
          <path d="M6.25 2.25v2.25M9.75 2.25v2.25M6.25 11.5v2.25M9.75 11.5v2.25M2.25 6.25h2.25M2.25 9.75h2.25M11.5 6.25h2.25M11.5 9.75h2.25" />
        </svg>
      );
    case "feather":
      return (
        <svg
          width={s()}
          height={s()}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M13 3c-2.6.15-5.6 1.55-7.4 3.8-1.45 1.8-2.1 4.1-2.35 6.2 2.1-.25 4.4-.9 6.2-2.35C11.7 8.85 12.85 5.6 13 3Z" />
          <path d="M3.25 13 9.75 6.5" />
          <path d="M6.75 9.5h3.1" />
        </svg>
      );
    case "folder":
      return <FolderIcon size={s()} />;
  }
}
