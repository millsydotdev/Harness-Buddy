# Bundled runtime dependency notices

The npm package bundles only the locked production dependency roots ink, react, semver and yaml and their required transitive packages. Their original package license, notice and copyright files are retained inside the bundle without modification. The exact canonical npm-shrinkwrap and production-bundle receipt bind package version, official npm registry tarball integrity and each package file tree.

The npm artifact for yoga-layout@3.2.1 declares MIT but does not include a standalone license file. The accompanying yoga-layout-3.2.1-LICENSE.txt reproduces the MIT permission and copyright notice displayed at the official upstream version tag: https://raw.githubusercontent.com/facebook/yoga/v3.2.1/LICENSE . The retained text SHA-256 is 55a2428c9ce7748b3389df9505f92f3fabe0329fa4e46469269c968c52e2e97d. This notice is supplemental; the original npm package bytes remain unchanged.

The package does not bundle dev dependencies, the optional Codex SDK, or optional type-only development peer packages. To update a dependency, update the single canonical shrinkwrap deliberately, perform a clean npm ci --omit=dev --ignore-scripts in a disposable package staging directory, review licenses, and regenerate the exact production bundle receipt with the maintained scripts/generate-bundle-receipt.mjs. Do not edit receipt hashes by hand.
