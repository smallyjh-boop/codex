package dev.qnapmusic.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InstallerTest {
    @Test
    fun comparesVersionsByNumber() {
        assertTrue(Installer.newer("0.10.0", "0.9.17"))
        assertTrue(Installer.newer("1.0.0", "0.99.99"))
        assertFalse(Installer.newer("0.9.17", "0.9.17"))
        assertFalse(Installer.newer("0.9.9", "0.9.17"))
        assertFalse(Installer.newer("", "0.9.17"))
    }
}
