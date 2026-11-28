UUID = hot-reload@buengenio
DEST = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)

# A copy, not a link: a half-finished checkout must never be what the shell
# loads at login.
install:
	mkdir -p $(DEST)
	cp $(UUID)/extension.js $(UUID)/metadata.json $(DEST)/
	@echo "Installed. Log out and back in, then: gnome-extensions enable $(UUID)"

.PHONY: install
