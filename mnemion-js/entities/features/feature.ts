// feature.ts — re-exports the Feature declaration types from shared/core so
// feature modules and composers depend only downward on shared/core while
// preserving the historical entities/features/feature import path.

export type {
  Feature,
  FeaturePattern,
  FeatureMigration,
  FeatureHandlerName,
  FeatureRoute,
  FeatureTool,
  FeatureSystemDoc,
} from "../../shared/core/kernel-types";
