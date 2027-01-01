# R_PROFILE_USER displaces R's usual startup file. Restore it before running user code,
# including for any child R processes started by that code.
local({
    directory <- Sys.getenv("OPENIDEA_PLOTS_DIR")
    prefix <- Sys.getenv("OPENIDEA_R_PLOT_PREFIX", unset = "r-")
    profile <- Sys.getenv("OPENIDEA_R_PROFILE_USER", unset = NA_character_)
    Sys.unsetenv(c("OPENIDEA_R_PROFILE_USER", "OPENIDEA_PLOTS_DIR", "OPENIDEA_R_PLOT_PREFIX"))
    if (is.na(profile)) {
        Sys.unsetenv("R_PROFILE_USER")
        profile <- if (file.exists(".Rprofile")) ".Rprofile" else "~/.Rprofile"
    } else {
        Sys.setenv(R_PROFILE_USER = profile)
    }
    if (file.exists(profile)) sys.source(profile, envir = globalenv())

    # One unique stem per device, one page number per plot. Explicit pdf()/png()
    # devices are independent of the default device.
    device_number <- 0L
    options(device = function(width = 7, height = 5, ...) {
        device_number <<- device_number + 1L
        stem <- tempfile(sprintf("%s%06d-", prefix, device_number), tmpdir = directory)
        filename <- paste0(gsub("%", "%%", stem, fixed = TRUE), "-%03d.png")
        grDevices::png(filename, width = width, height = height, units = "in", res = 144, ...)
    })
})
