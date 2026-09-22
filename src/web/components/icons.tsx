import type { LucideIcon, LucideProps } from 'lucide-react';
import * as Lucide from 'lucide-react';

function decorativeIcon(Icon: LucideIcon) {
  return function DecorativeIcon(props: LucideProps) {
    return <Icon aria-hidden="true" focusable="false" {...props} />;
  };
}

export const Activity = decorativeIcon(Lucide.Activity);
export const ArrowLeft = decorativeIcon(Lucide.ArrowLeft);
export const ArrowRight = decorativeIcon(Lucide.ArrowRight);
export const Bell = decorativeIcon(Lucide.Bell);
export const BookOpen = decorativeIcon(Lucide.BookOpen);
export const Boxes = decorativeIcon(Lucide.Boxes);
export const Braces = decorativeIcon(Lucide.Braces);
export const Check = decorativeIcon(Lucide.Check);
export const ChevronDown = decorativeIcon(Lucide.ChevronDown);
export const ChevronRight = decorativeIcon(Lucide.ChevronRight);
export const CircleHelp = decorativeIcon(Lucide.CircleHelp);
export const Clock3 = decorativeIcon(Lucide.Clock3);
export const Database = decorativeIcon(Lucide.Database);
export const FileArchive = decorativeIcon(Lucide.FileArchive);
export const FileSearch = decorativeIcon(Lucide.FileSearch);
export const FileText = decorativeIcon(Lucide.FileText);
export const Filter = decorativeIcon(Lucide.Filter);
export const Fingerprint = decorativeIcon(Lucide.Fingerprint);
export const Gauge = decorativeIcon(Lucide.Gauge);
export const GitFork = decorativeIcon(Lucide.GitFork);
export const Globe2 = decorativeIcon(Lucide.Globe2);
export const HardDrive = decorativeIcon(Lucide.HardDrive);
export const Hash = decorativeIcon(Lucide.Hash);
export const Home = decorativeIcon(Lucide.Home);
export const Info = decorativeIcon(Lucide.Info);
export const KeyRound = decorativeIcon(Lucide.KeyRound);
export const Layers3 = decorativeIcon(Lucide.Layers3);
export const Link2 = decorativeIcon(Lucide.Link2);
export const LoaderCircle = decorativeIcon(Lucide.LoaderCircle);
export const LockKeyhole = decorativeIcon(Lucide.LockKeyhole);
export const MessageSquareWarning = decorativeIcon(Lucide.MessageSquareWarning);
export const Network = decorativeIcon(Lucide.Network);
export const PanelRight = decorativeIcon(Lucide.PanelRight);
export const Plus = decorativeIcon(Lucide.Plus);
export const RefreshCw = decorativeIcon(Lucide.RefreshCw);
export const Search = decorativeIcon(Lucide.Search);
export const Send = decorativeIcon(Lucide.Send);
export const Server = decorativeIcon(Lucide.Server);
export const ShieldCheck = decorativeIcon(Lucide.ShieldCheck);
export const Sparkles = decorativeIcon(Lucide.Sparkles);
export const UploadCloud = decorativeIcon(Lucide.UploadCloud);
export const UserRound = decorativeIcon(Lucide.UserRound);
export const UsersRound = decorativeIcon(Lucide.UsersRound);
export const Workflow = decorativeIcon(Lucide.Workflow);
export const X = decorativeIcon(Lucide.X);
export const Zap = decorativeIcon(Lucide.Zap);
