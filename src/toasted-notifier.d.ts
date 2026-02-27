// toasted-notifier is a drop-in fork of node-notifier with an identical API.
// Re-export the node-notifier types under the toasted-notifier module name.
declare module "toasted-notifier" {
  import nodeNotifier = require("node-notifier");
  const notifier: typeof nodeNotifier;
  export = notifier;
}
