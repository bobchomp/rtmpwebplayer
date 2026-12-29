// The title and description viewers see. Settings can turn them off
// (showTitles: false), for a channel that doesn't use them: then viewers,
// YouTube, Facebook and the stats get none, and the channel's name stands in
// where a title is needed. What was typed is kept, so turning them back on
// brings it back.
function titlesShown(channel) {
  return channel.showTitles !== false;
}
function title(channel) {
  return titlesShown(channel) ? channel.title || '' : '';
}
function description(channel) {
  return titlesShown(channel) ? channel.description || '' : '';
}
module.exports = { titlesShown, title, description };
