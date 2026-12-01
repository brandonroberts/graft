export { createPatchAdapter, patchAdapter, MECHANISM } from './adapter.js';
export * from './patchfile.js';
export * from './pnpm.js';
export {
  manifestRoot,
  bunApplier,
  npmApplier,
  yarnApplier,
  yarnPatchSpec,
  npmMajor,
  NPM_NATIVE_PATCH_MAJOR,
  vendorApplier,
  graftApplier,
  GRAFT_POSTINSTALL,
  patchPackageApplier,
  pnpmApplier,
  readPinKeys,
  selectApplier,
  toPatchPackageFormat,
  patchPackageFileName,
  PATCH_PACKAGE_DIR,
  type ApplierName,
  type ApplierContext,
  type UnconfigureContext,
  type UnconfigureOutcome,
  type PatchApplier,
} from './appliers.js';
export {
  buildVendorTarball,
  installVendoredTarball,
  unconfigureVendoredTarball,
  vendorUnconfigure,
  tarballContents,
  vendoredTarballProblems,
  vendorFileName,
  VENDOR_DIR,
  type TarballBuilder,
  type VendorContext,
} from './vendor.js';
export { applyToInstalledCopy, findInstalledCopies, writeNewInode } from './installed.js';
export { patchAdapter as default } from './adapter.js';
export { captureInstalledChanges } from './capture.js';
export { cargoVendorApplier, cargoVendorDir, cargoWorkspaceManifest, unusedPatches } from './cargo.js';
export { getTomlValue, getTomlKeys, getTomlTableBody, setTomlValue, removeTomlValue, inlineTableString } from './toml.js';
export { buildPatchedDir, writePatchedDir, patchedDirProblems, treeDifferences, treeFiles } from './vendor-dir.js';
export { goReplaceApplier, goVendorDir } from './go.js';
export { wheelVendorApplier, buildPatchedWheel } from './pypi.js';
