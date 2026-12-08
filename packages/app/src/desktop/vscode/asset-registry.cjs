const registry = require("@react-native/assets-registry/registry");
const { resolveVscodeAssetUrl } = require("./asset-url");

exports.registerAsset = (asset) =>
  registry.registerAsset({
    ...asset,
    httpServerLocation: resolveVscodeAssetUrl(asset.httpServerLocation),
  });
