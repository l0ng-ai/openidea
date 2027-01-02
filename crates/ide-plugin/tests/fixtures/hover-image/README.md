# Hover image fixture

Over the value of a `src="…"` attribute in an XML document, shows the value as
text and names it as the picture to show, unchecked: what the IDE may show is
the host's decision.

Used by `cargo test -p ide-host --test integration plugin_hover_image` to
exercise the optional `hover-image-provider` export. It is not a marketplace
plugin.
