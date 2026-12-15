/**
 * The starter question pool (50, village level) and the random pick shown
 * on an empty chat. Wording lives under chat.starter.cards.<id> in the
 * locale files.
 */
import type { LucideIcon } from "lucide-react";
import {
  Baby,
  Briefcase,
  Building2,
  ChartColumn,
  CloudRain,
  Droplets,
  GitCompareArrows,
  GraduationCap,
  HandHeart,
  HeartPulse,
  House,
  Landmark,
  Leaf,
  Lightbulb,
  ListOrdered,
  MapPin,
  Network,
  Recycle,
  Route,
  Scale,
  ShieldAlert,
  Sprout,
  Store,
  Tractor,
  TrendingUp,
  Users,
  Wallet,
} from "lucide-react";

export type StarterAction = "send" | "fill";
export type StarterKind = "analysis" | "explore";

export interface StarterCard {
  id: string;
  icon: LucideIcon;
  kind: StarterKind;
  action: StarterAction;
}

const STARTER_CARDS: StarterCard[] = [
  { id: "overview", icon: ChartColumn, kind: "analysis", action: "send" },
  { id: "topProblems", icon: ListOrdered, kind: "analysis", action: "send" },
  { id: "compareVillages", icon: GitCompareArrows, kind: "analysis", action: "send" },
  { id: "rootCauses", icon: Network, kind: "analysis", action: "send" },
  { id: "village", icon: MapPin, kind: "analysis", action: "fill" },
  { id: "strengths", icon: Sprout, kind: "explore", action: "send" },
  { id: "water", icon: Droplets, kind: "explore", action: "send" },
  { id: "debt", icon: Wallet, kind: "analysis", action: "send" },
  { id: "income", icon: TrendingUp, kind: "analysis", action: "send" },
  { id: "elderly", icon: HandHeart, kind: "analysis", action: "send" },
  { id: "youth", icon: GraduationCap, kind: "analysis", action: "send" },
  { id: "health", icon: HeartPulse, kind: "analysis", action: "send" },
  { id: "priorities", icon: ListOrdered, kind: "analysis", action: "send" },
  { id: "sharedProblems", icon: Network, kind: "analysis", action: "send" },
  { id: "uniqueProblems", icon: ShieldAlert, kind: "analysis", action: "send" },
  { id: "mostVulnerable", icon: ShieldAlert, kind: "analysis", action: "send" },
  { id: "groupsWork", icon: Users, kind: "analysis", action: "send" },
  { id: "agricultureCompare", icon: Tractor, kind: "analysis", action: "send" },
  { id: "environment", icon: Leaf, kind: "analysis", action: "send" },
  { id: "climate", icon: CloudRain, kind: "analysis", action: "send" },
  { id: "migration", icon: Route, kind: "analysis", action: "send" },
  { id: "bestPractice", icon: Lightbulb, kind: "analysis", action: "send" },
  { id: "resourceGaps", icon: Scale, kind: "analysis", action: "send" },
  { id: "market", icon: Store, kind: "analysis", action: "send" },
  { id: "tourism", icon: Landmark, kind: "explore", action: "send" },
  { id: "education", icon: GraduationCap, kind: "analysis", action: "send" },
  { id: "children", icon: Baby, kind: "analysis", action: "send" },
  { id: "infrastructure", icon: Building2, kind: "analysis", action: "send" },
  { id: "housing", icon: House, kind: "explore", action: "send" },
  { id: "jobs", icon: Briefcase, kind: "analysis", action: "send" },
  { id: "causeEffect", icon: Network, kind: "analysis", action: "send" },
  { id: "quickWins", icon: Lightbulb, kind: "analysis", action: "send" },
  { id: "bestOff", icon: ChartColumn, kind: "analysis", action: "send" },
  { id: "cooperation", icon: Users, kind: "explore", action: "send" },
  { id: "localWisdom", icon: Sprout, kind: "explore", action: "send" },
  { id: "waste", icon: Recycle, kind: "explore", action: "send" },
  { id: "safety", icon: ShieldAlert, kind: "explore", action: "send" },
  { id: "funding", icon: Wallet, kind: "analysis", action: "send" },
  { id: "leadership", icon: Landmark, kind: "analysis", action: "send" },
  { id: "foodSecurity", icon: Sprout, kind: "analysis", action: "send" },
  { id: "disability", icon: HandHeart, kind: "explore", action: "send" },
  { id: "trends", icon: TrendingUp, kind: "analysis", action: "send" },
  { id: "villageProblems", icon: MapPin, kind: "analysis", action: "fill" },
  { id: "villageResources", icon: Sprout, kind: "explore", action: "fill" },
  { id: "villageCompareTwo", icon: GitCompareArrows, kind: "analysis", action: "fill" },
  { id: "villagePriorities", icon: ListOrdered, kind: "analysis", action: "fill" },
  { id: "villageIncome", icon: Wallet, kind: "analysis", action: "fill" },
  { id: "villageHealth", icon: HeartPulse, kind: "analysis", action: "fill" },
  { id: "villageWater", icon: Droplets, kind: "explore", action: "fill" },
  { id: "villageStory", icon: MapPin, kind: "explore", action: "fill" },
];

/** How many cards show at once, and how many of them are analysis. */
const SHOWN = 8;
const SHOWN_ANALYSIS = 6;

function shuffled<T>(items: T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * A random set of SHOWN cards from the pool: SHOWN_ANALYSIS analysis cards
 * and the rest explore cards, in random order.
 */
export function pickStarterCards(random: () => number = Math.random): StarterCard[] {
  const analysis = shuffled(STARTER_CARDS.filter((c) => c.kind === "analysis"), random).slice(0, SHOWN_ANALYSIS);
  const explore = shuffled(STARTER_CARDS.filter((c) => c.kind === "explore"), random).slice(0, SHOWN - analysis.length);
  return shuffled([...analysis, ...explore], random);
}

/** Number of starter questions in the pool. */
export const STARTER_POOL_SIZE = STARTER_CARDS.length;
