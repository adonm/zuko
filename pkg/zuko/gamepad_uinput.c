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
    if (ioctl(fd, UI_SET_ABSBIT, (unsigned long)code) < 0) {
        return -1;
    }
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

int32_t zuko_uinput_gamepad_update(
    int32_t fd,
    uint16_t buttons,
    int16_t lx,
    int16_t ly,
    int16_t rx,
    int16_t ry,
    uint8_t lt,
    uint8_t rt
) {
    if (fd < 0) return -1;
    struct input_event evs[20];
    size_t n = 0;

    static const uint16_t k_btn_codes[11] = {
        BTN_SOUTH,  /* bit 0:  A */
        BTN_EAST,   /* bit 1:  B */
        BTN_WEST,   /* bit 2:  X */
        BTN_NORTH,  /* bit 3:  Y */
        BTN_TL,     /* bit 4:  LB */
        BTN_TR,     /* bit 5:  RB */
        BTN_SELECT, /* bit 6:  Back / Select */
        BTN_START,  /* bit 7:  Start */
        BTN_MODE,   /* bit 8:  Guide / Steam */
        BTN_THUMBL, /* bit 9:  L3 */
        BTN_THUMBR, /* bit 10: R3 */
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
    int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK | O_CLOEXEC);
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
    (void)ioctl(fd, UI_DEV_DESTROY);
    (void)close(fd);
}

#else

int32_t zuko_uinput_gamepad_open(void) {
    return -1;
}

int32_t zuko_uinput_gamepad_update(
    int32_t fd,
    uint16_t buttons,
    int16_t lx,
    int16_t ly,
    int16_t rx,
    int16_t ry,
    uint8_t lt,
    uint8_t rt
) {
    (void)fd;
    (void)buttons;
    (void)lx;
    (void)ly;
    (void)rx;
    (void)ry;
    (void)lt;
    (void)rt;
    return -1;
}

void zuko_uinput_gamepad_close(int32_t fd) {
    (void)fd;
}

#endif
