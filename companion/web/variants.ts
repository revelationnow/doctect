import type { AppState } from '../../types';
import { DEVICE_PROFILES, getProfile } from '../../services/deviceExport/deviceProfiles';

export const TABLETS = DEVICE_PROFILES.filter(profile => profile.platform === 'remarkable');

const shape = ({ width, height }: { width: number; height: number }) => Math.min(width, height) / Math.max(width, height);

/** The planner's versions, those with the shape of the owner's tablet first, otherwise in the planner's own order. */
export function orderVariants(state: AppState, profileId: string | null): { id: string; name: string; matches: boolean }[] {
  const tablet = profileId ? getProfile(profileId) : undefined;
  const type = state.nodes[state.rootId]?.type;
  const variants = Object.entries(state.variants).map(([id, variant]) => {
    const page = variant.templates[type] ?? Object.values(variant.templates)[0];
    return { id, name: variant.name || id, matches: Boolean(tablet && page && Math.abs(shape(page) / shape(tablet) - 1) < 0.02) };
  });
  return [...variants.filter(variant => variant.matches), ...variants.filter(variant => !variant.matches)];
}
