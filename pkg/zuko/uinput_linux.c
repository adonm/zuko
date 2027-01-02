#define _POSIX_C_SOURCE 200809L
#include <stdint.h>

#ifdef __linux__

#include <errno.h>
#include <fcntl.h>
#include <linux/input-event-codes.h>
#include <linux/uinput.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

static int zuko_set_abs(int fd, uint16_t code, int32_t min, int32_t max, int32_t fuzz, int32_t flat) {
    if (ioctl(fd, UI_SET_ABSBIT, (unsigned long)code) < 0) return -1;
    struct uinput_abs_setup setup;
    memset(&setup, 0, sizeof(setup));
    setup.code = code;
    setup.absinfo.minimum = min;
    setup.absinfo.maximum = max;
    setup.absinfo.fuzz = fuzz;
    setup.absinfo.flat = flat;
    return ioctl(fd, UI_ABS_SETUP, &setup);
}

static void zuko_fill_ev(struct input_event *ev, uint16_t type, uint16_t code, int32_t value) {
    memset(ev, 0, sizeof(*ev));
    ev->type = type;
    ev->code = code;
    ev->value = value;
}

static int32_t zuko_write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static int zuko_open_uinput_fd(void) {
    return open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
}

static void zuko_destroy_fd(int32_t fd) {
    if (fd < 0) return;
    (void)ioctl(fd, UI_DEV_DESTROY);
    (void)close(fd);
}

/* --- Virtual Xbox 360 Gamepad --- */

int32_t zuko_uinput_gamepad_update(
    int32_t fd, uint16_t buttons, int16_t lx, int16_t ly,
    int16_t rx, int16_t ry, uint8_t lt, uint8_t rt
) {
    if (fd < 0) return -1;
    struct input_event evs[20];
    size_t n = 0;
    static const uint16_t k_btn_codes[11] = {
        BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH,
        BTN_TL, BTN_TR, BTN_SELECT, BTN_START, BTN_MODE,
        BTN_THUMBL, BTN_THUMBR,
    };
    for (size_t i = 0; i < 11; i++) {
        zuko_fill_ev(&evs[n++], EV_KEY, k_btn_codes[i], (buttons & (uint16_t)(1u << i)) ? 1 : 0);
    }
    int32_t hat_y = ((buttons & (1u << 12)) ? 1 : 0) - ((buttons & (1u << 11)) ? 1 : 0);
    int32_t hat_x = ((buttons & (1u << 14)) ? 1 : 0) - ((buttons & (1u << 13)) ? 1 : 0);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_X, (int32_t)lx);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_Y, (int32_t)ly);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_RX, (int32_t)rx);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_RY, (int32_t)ry);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_Z, (int32_t)lt);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_RZ, (int32_t)rt);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_HAT0X, hat_x);
    zuko_fill_ev(&evs[n++], EV_ABS, ABS_HAT0Y, hat_y);
    zuko_fill_ev(&evs[n++], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, n * sizeof(evs[0]));
}

int32_t zuko_uinput_gamepad_open(void) {
    int fd = zuko_open_uinput_fd();
    if (fd < 0) return -1;
    static const uint16_t k_keys[11] = {
        BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH,
        BTN_TL, BTN_TR, BTN_SELECT, BTN_START, BTN_MODE,
        BTN_THUMBL, BTN_THUMBR,
    };
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_KEY) < 0) goto fail;
    for (size_t i = 0; i < 11; i++) {
        if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)k_keys[i]) < 0) goto fail;
    }
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_ABS) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_X, -32768, 32767, 16, 128) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_Y, -32768, 32767, 16, 128) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_RX, -32768, 32767, 16, 128) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_RY, -32768, 32767, 16, 128) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_Z, 0, 255, 0, 0) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_RZ, 0, 255, 0, 0) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_HAT0X, -1, 1, 0, 0) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_HAT0Y, -1, 1, 0, 0) < 0) goto fail;

    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_USB;
    usetup.id.vendor = 0x045e;
    usetup.id.product = 0x028e;
    usetup.id.version = 0x0110;
    static const char k_name[] = "Zuko Virtual Gamepad";
    memcpy(usetup.name, k_name, sizeof(k_name));
    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0) goto fail;
    if (ioctl(fd, UI_DEV_CREATE) < 0) goto fail;
    (void)zuko_uinput_gamepad_update(fd, 0, 0, 0, 0, 0, 0, 0);
    return (int32_t)fd;
fail:
    close(fd);
    return -1;
}

void zuko_uinput_gamepad_close(int32_t fd) {
    if (fd < 0) return;
    (void)zuko_uinput_gamepad_update(fd, 0, 0, 0, 0, 0, 0, 0);
    zuko_destroy_fd(fd);
}

/* --- Virtual Absolute Pointer (Wayland / Gamescope / X11) --- */

int32_t zuko_uinput_abs_open(void) {
    int fd = zuko_open_uinput_fd();
    if (fd < 0) return -1;
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_KEY) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_LEFT) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_RIGHT) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_MIDDLE) < 0) goto fail;
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_ABS) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_X, 0, 65535, 0, 0) < 0) goto fail;
    if (zuko_set_abs(fd, ABS_Y, 0, 65535, 0, 0) < 0) goto fail;
    if (ioctl(fd, UI_SET_PROPBIT, (unsigned long)INPUT_PROP_POINTER) < 0) {
        /* non-fatal on older kernels */
    }
    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_USB;
    usetup.id.vendor = 0x0627;
    usetup.id.product = 0x0001;
    usetup.id.version = 0x0001;
    static const char k_name[] = "Zuko Virtual Pointer";
    memcpy(usetup.name, k_name, sizeof(k_name));
    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0) goto fail;
    if (ioctl(fd, UI_DEV_CREATE) < 0) goto fail;
    return (int32_t)fd;
fail:
    close(fd);
    return -1;
}

int32_t zuko_uinput_abs_move(int32_t fd, uint16_t nx, uint16_t ny) {
    if (fd < 0) return -1;
    struct input_event evs[3];
    zuko_fill_ev(&evs[0], EV_ABS, ABS_X, (int32_t)nx);
    zuko_fill_ev(&evs[1], EV_ABS, ABS_Y, (int32_t)ny);
    zuko_fill_ev(&evs[2], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, sizeof(evs));
}

int32_t zuko_uinput_abs_btn(int32_t fd, uint8_t button, uint8_t pressed) {
    if (fd < 0) return -1;
    uint16_t code = (button == 1) ? BTN_MIDDLE : (button == 2) ? BTN_RIGHT : BTN_LEFT;
    struct input_event evs[2];
    zuko_fill_ev(&evs[0], EV_KEY, code, pressed ? 1 : 0);
    zuko_fill_ev(&evs[1], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, sizeof(evs));
}

void zuko_uinput_abs_close(int32_t fd) {
    if (fd < 0) return;
    struct input_event evs[4];
    zuko_fill_ev(&evs[0], EV_KEY, BTN_LEFT, 0);
    zuko_fill_ev(&evs[1], EV_KEY, BTN_RIGHT, 0);
    zuko_fill_ev(&evs[2], EV_KEY, BTN_MIDDLE, 0);
    zuko_fill_ev(&evs[3], EV_SYN, SYN_REPORT, 0);
    (void)zuko_write_all(fd, evs, sizeof(evs));
    zuko_destroy_fd(fd);
}

/* --- Virtual Relative Mouse + Scroll Wheel (Pointer Lock / FPS + Scroll) --- */

int32_t zuko_uinput_rel_open(void) {
    int fd = zuko_open_uinput_fd();
    if (fd < 0) return -1;
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_KEY) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_LEFT) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_RIGHT) < 0) goto fail;
    if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)BTN_MIDDLE) < 0) goto fail;
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_REL) < 0) goto fail;
    if (ioctl(fd, UI_SET_RELBIT, (unsigned long)REL_X) < 0) goto fail;
    if (ioctl(fd, UI_SET_RELBIT, (unsigned long)REL_Y) < 0) goto fail;
    if (ioctl(fd, UI_SET_RELBIT, (unsigned long)REL_WHEEL) < 0) goto fail;
    if (ioctl(fd, UI_SET_RELBIT, (unsigned long)REL_HWHEEL) < 0) goto fail;

    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_USB;
    usetup.id.vendor = 0x1d6b;
    usetup.id.product = 0x0105;
    usetup.id.version = 0x0001;
    static const char k_name[] = "Zuko Virtual Mouse";
    memcpy(usetup.name, k_name, sizeof(k_name));
    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0) goto fail;
    if (ioctl(fd, UI_DEV_CREATE) < 0) goto fail;
    return (int32_t)fd;
fail:
    close(fd);
    return -1;
}

int32_t zuko_uinput_rel_move(int32_t fd, int16_t dx, int16_t dy) {
    if (fd < 0) return -1;
    struct input_event evs[3];
    size_t n = 0;
    if (dx != 0) zuko_fill_ev(&evs[n++], EV_REL, REL_X, (int32_t)dx);
    if (dy != 0) zuko_fill_ev(&evs[n++], EV_REL, REL_Y, (int32_t)dy);
    if (n == 0) return 0;
    zuko_fill_ev(&evs[n++], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, n * sizeof(evs[0]));
}

int32_t zuko_uinput_rel_scroll(int32_t fd, int16_t dx, int16_t dy) {
    if (fd < 0) return -1;
    struct input_event evs[3];
    size_t n = 0;
    if (dy != 0) zuko_fill_ev(&evs[n++], EV_REL, REL_WHEEL, -(int32_t)dy);
    if (dx != 0) zuko_fill_ev(&evs[n++], EV_REL, REL_HWHEEL, (int32_t)dx);
    if (n == 0) return 0;
    zuko_fill_ev(&evs[n++], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, n * sizeof(evs[0]));
}

void zuko_uinput_rel_close(int32_t fd) {
    if (fd < 0) return;
    struct input_event evs[4];
    zuko_fill_ev(&evs[0], EV_KEY, BTN_LEFT, 0);
    zuko_fill_ev(&evs[1], EV_KEY, BTN_RIGHT, 0);
    zuko_fill_ev(&evs[2], EV_KEY, BTN_MIDDLE, 0);
    zuko_fill_ev(&evs[3], EV_SYN, SYN_REPORT, 0);
    (void)zuko_write_all(fd, evs, sizeof(evs));
    zuko_destroy_fd(fd);
}

/* --- Virtual Keyboard (Wayland / Gamescope / X11) --- */

int32_t zuko_uinput_kbd_open(void) {
    int fd = zuko_open_uinput_fd();
    if (fd < 0) return -1;
    if (ioctl(fd, UI_SET_EVBIT, (unsigned long)EV_KEY) < 0) goto fail;
    for (uint16_t code = 1; code <= 248; code++) {
        if (ioctl(fd, UI_SET_KEYBIT, (unsigned long)code) < 0) goto fail;
    }
    struct uinput_setup usetup;
    memset(&usetup, 0, sizeof(usetup));
    usetup.id.bustype = BUS_USB;
    usetup.id.vendor = 0x1d6b;
    usetup.id.product = 0x0104;
    usetup.id.version = 0x0001;
    static const char k_name[] = "Zuko Virtual Keyboard";
    memcpy(usetup.name, k_name, sizeof(k_name));
    if (ioctl(fd, UI_DEV_SETUP, &usetup) < 0) goto fail;
    if (ioctl(fd, UI_DEV_CREATE) < 0) goto fail;
    return (int32_t)fd;
fail:
    close(fd);
    return -1;
}

int32_t zuko_uinput_kbd_key(int32_t fd, uint16_t keycode, uint8_t pressed) {
    if (fd < 0 || keycode == 0 || keycode > 248) return -1;
    struct input_event evs[2];
    zuko_fill_ev(&evs[0], EV_KEY, keycode, pressed ? 1 : 0);
    zuko_fill_ev(&evs[1], EV_SYN, SYN_REPORT, 0);
    return zuko_write_all(fd, evs, sizeof(evs));
}

void zuko_uinput_kbd_close(int32_t fd) {
    if (fd < 0) return;
    static const uint16_t k_mods[8] = {
        KEY_LEFTSHIFT, KEY_RIGHTSHIFT, KEY_LEFTCTRL, KEY_RIGHTCTRL,
        KEY_LEFTALT, KEY_RIGHTALT, KEY_LEFTMETA, KEY_RIGHTMETA,
    };
    struct input_event evs[9];
    for (size_t i = 0; i < 8; i++) zuko_fill_ev(&evs[i], EV_KEY, k_mods[i], 0);
    zuko_fill_ev(&evs[8], EV_SYN, SYN_REPORT, 0);
    (void)zuko_write_all(fd, evs, sizeof(evs));
    zuko_destroy_fd(fd);
}

#else

int32_t zuko_uinput_gamepad_open(void) { return -1; }
int32_t zuko_uinput_gamepad_update(int32_t fd, uint16_t b, int16_t lx, int16_t ly, int16_t rx, int16_t ry, uint8_t lt, uint8_t rt) {
    (void)fd; (void)b; (void)lx; (void)ly; (void)rx; (void)ry; (void)lt; (void)rt; return -1;
}
void zuko_uinput_gamepad_close(int32_t fd) { (void)fd; }
int32_t zuko_uinput_abs_open(void) { return -1; }
int32_t zuko_uinput_abs_move(int32_t fd, uint16_t nx, uint16_t ny) { (void)fd; (void)nx; (void)ny; return -1; }
int32_t zuko_uinput_abs_btn(int32_t fd, uint8_t btn, uint8_t p) { (void)fd; (void)btn; (void)p; return -1; }
void zuko_uinput_abs_close(int32_t fd) { (void)fd; }
int32_t zuko_uinput_rel_open(void) { return -1; }
int32_t zuko_uinput_rel_move(int32_t fd, int16_t dx, int16_t dy) { (void)fd; (void)dx; (void)dy; return -1; }
int32_t zuko_uinput_rel_scroll(int32_t fd, int16_t dx, int16_t dy) { (void)fd; (void)dx; (void)dy; return -1; }
void zuko_uinput_rel_close(int32_t fd) { (void)fd; }
int32_t zuko_uinput_kbd_open(void) { return -1; }
int32_t zuko_uinput_kbd_key(int32_t fd, uint16_t kc, uint8_t p) { (void)fd; (void)kc; (void)p; return -1; }
void zuko_uinput_kbd_close(int32_t fd) { (void)fd; }

#endif