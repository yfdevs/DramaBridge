import type { ReactNode } from "react";
import {
  ClapperboardPlayIcon, ClockIcon, CloudIcon, CloudUploadIcon, DangerTriangleIcon,
  DocumentAddIcon, FolderOpenIcon, InboxIcon, ListIcon, SearchIcon, StopwatchIcon,
  TerminalIcon, UserSearchIcon, VerifiedIcon, type SolarIcon,
} from "./solar-icons";

const stateIcons = {
  empty: InboxIcon,
  search: SearchIcon,
  account: UserSearchIcon,
  video: ClapperboardPlayIcon,
  folder: FolderOpenIcon,
  upload: CloudUploadIcon,
  logs: TerminalIcon,
  pending: ClockIcon,
  offline: CloudIcon,
  error: DangerTriangleIcon,
  success: VerifiedIcon,
  loading: StopwatchIcon,
} satisfies Record<string, SolarIcon>;

export type StateVariant = keyof typeof stateIcons;

const backdropPaths = {
  empty:
    "M26 94C10 92 3 80 8 67C-1 51 10 34 27 33C28 15 48 7 63 16C77 0 101 6 108 24C129 16 147 29 145 48C163 54 165 75 151 85C144 103 119 109 101 101C80 115 59 105 49 100C41 103 31 101 26 94Z",
  error:
    "M20 89C3 82 2 63 14 53C8 33 23 17 42 23C51 3 75 1 88 15C108 3 128 16 128 34C150 31 163 48 153 66C166 83 150 102 131 98C114 113 95 104 83 98C63 113 43 105 37 96C30 98 24 95 20 89Z",
  progress:
    "M17 83C3 75 4 56 18 49C12 29 30 16 47 24C54 4 77 1 91 17C107 8 128 17 128 34C149 30 163 49 151 65C164 82 148 100 130 96C120 112 97 111 84 99C66 111 45 105 39 94C30 98 21 93 17 83Z",
};

function Badge({ icon: Icon }: { icon: SolarIcon }) {
  return <span className="db-state-art-badge"><Icon /></span>;
}

export function StateArtwork({ variant, inline }: { variant: StateVariant; inline?: boolean }) {
  const Icon = stateIcons[variant];
  if (inline) return <Icon size={16} />;

  let backdrop = backdropPaths.empty;
  let drawing: ReactNode;
  switch (variant) {
    case "logs":
    case "video":
      drawing = (
        <div className="db-state-code-window">
          <span className="db-state-window-controls">
            <i /><i /><i />
          </span>
          <Icon size={40} />
        </div>
      );
      break;
    case "account":
    case "folder":
    case "search":
      drawing = (
        <>
          {variant !== "search" && <div className="db-state-paper-back" />}
          <div className="db-state-paper">
            {variant === "account" ? <Icon /> : <ListIcon />}
            <span className="db-state-art-line" />
            <span className="db-state-art-line db-state-art-line-short" />
          </div>
          {variant === "search" && <div className="db-state-search-lens"><Icon size={48} /></div>}
          {variant === "folder" && <Badge icon={Icon} />}
        </>
      );
      break;
    case "upload":
      backdrop = backdropPaths.progress;
      drawing = (
        <>
          <div className="db-state-upload-cloud">
            <Icon size={48} />
          </div>
          <div className="db-state-upload-file">
            <DocumentAddIcon />
          </div>
          <span className="db-state-upload-trail">
            <i />
            <i />
            <i />
          </span>
        </>
      );
      break;
    case "offline":
      backdrop = backdropPaths.error;
      drawing = (
        <>
          <div className="db-state-cloud-shape">
            <Icon size={48} />
          </div>
          <div className="db-state-plug db-state-plug-left">
            <i />
            <i />
          </div>
          <div className="db-state-plug db-state-plug-right">
            <i />
            <i />
          </div>
          <span className="db-state-disconnect">· · ·</span>
        </>
      );
      break;
    case "success":
      backdrop = backdropPaths.progress;
      drawing = (
        <>
          <div className="db-state-success-ring" />
          <div className="db-state-success-seal">
            <Icon size={48} />
          </div>
          <span className="db-state-confetti db-state-confetti-one" />
          <span className="db-state-confetti db-state-confetti-two" />
        </>
      );
      break;
    case "loading":
      backdrop = backdropPaths.progress;
      drawing = (
        <>
          <div className="db-state-loading-orbit">
            <i />
            <i />
            <i />
          </div>
          <div className="db-state-loading-core">
            <Icon size={48} />
          </div>
        </>
      );
      break;
    case "pending":
      backdrop = backdropPaths.progress;
      drawing = (
        <>
          <div className="db-state-calendar">
            <span className="db-state-calendar-rings">
              <i />
              <i />
            </span>
            <span className="db-state-calendar-grid">
              <i />
              <i />
              <i />
              <i />
              <i />
              <i />
            </span>
          </div>
          <Badge icon={Icon} />
        </>
      );
      break;
    case "error":
      backdrop = backdropPaths.error;
      drawing = (
        <>
          <div className="db-state-server-stack">
            <div>
              <span />
              <i />
            </div>
            <div>
              <span />
              <i />
            </div>
            <div>
              <span />
              <i />
            </div>
          </div>
          <Badge icon={Icon} />
        </>
      );
      break;
    default:
      drawing = (
        <>
          <div className="db-state-inbox-sheet">
            <span className="db-state-art-line" />
            <span className="db-state-art-line db-state-art-line-short" />
          </div>
          <div className="db-state-inbox">
            <span />
          </div>
        </>
      );
  }
  return (
    <div className="db-state-artwork" data-art={variant} aria-hidden="true">
      <svg className="db-state-backdrop" viewBox="0 0 160 112" focusable="false">
        <path d={backdrop} />
      </svg>
      <span className="db-state-satellite" />
      {drawing}
    </div>
  );
}
