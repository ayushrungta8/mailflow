package sh.mailflow.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.lang.reflect.Method;
import org.junit.Test;

public class MailFlowNativePluginSecurityTest {
    @Test
    public void comparesForkRevisionsAndRejectsUpstreamUpdates() {
        assertTrue(MailFlowNativePlugin.isNewerVersion("ayush-v4.5.3-fork.10", "4.5.3-fork.3"));
        assertTrue(MailFlowNativePlugin.isNewerVersion("ayush-v4.5.4-fork.1", "4.5.3-fork.10"));
        assertFalse(MailFlowNativePlugin.isNewerVersion("ayush-v4.5.3-fork.3", "4.5.3-fork.3"));
        assertFalse(MailFlowNativePlugin.isNewerVersion("ayush-v4.5.3-fork.2", "4.5.3-fork.3"));
        assertFalse(MailFlowNativePlugin.isNewerVersion("v4.5.4", "4.5.3-fork.3"));
    }

    @Test
    public void normalizeHostRejectsCleartextPublicHosts() throws Exception {
        Method normalizeHost = MailFlowNativePlugin.class.getDeclaredMethod("normalizeHost", String.class);
        normalizeHost.setAccessible(true);

        assertNull(normalizeHost.invoke(null, "http://mail.example.com"));
    }
}
