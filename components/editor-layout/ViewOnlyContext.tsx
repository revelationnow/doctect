import { createContext, useContext } from 'react';

/**
 * True inside an editor that only shows its project (Gallery View First, while the project is being saved).
 * Components hide or switch off their edit controls. This is presentation: what makes an edit impossible is
 * ProjectEditor's `viewOnlyModel`, which passes on nothing but viewing actions.
 */
export const ViewOnlyContext = createContext(false);
export const useViewOnly = () => useContext(ViewOnlyContext);

/** Attributes for a group of edit controls that stays in place, so the layout does not move when editing unlocks. */
export const switchedOff = (viewOnly: boolean) => viewOnly ? { inert: true, style: { opacity: 0.4 } } : {};
