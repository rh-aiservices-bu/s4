import {
  Breadcrumb,
  BreadcrumbItem,
  Button,
  DataList,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  Form,
  FormGroup,
  FormHelperText,
  FormSelect,
  FormSelectOption,
  HelperText,
  HelperTextItem,
  ModalBody,
  ModalFooter,
  ModalHeader,
  TextInput,
} from '@patternfly/react-core';
import { hasFailures } from '@app/utils/locationFailures';
import { Modal } from '@app/components/Modal/Modal';
import { FolderIcon, PlusIcon } from '@patternfly/react-icons';
import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { FileEntry, storageService } from '@app/services/storageService';
import { LocationsError } from '@app/components/StorageRouteGuard/LocationsError';
import { notifyError, notifySuccess } from '@app/utils/notifications';
import { folderPath, getFolderNameProblem } from '@app/utils/validation';
import { useOncePerDialog, useStorageLocations } from '@app/hooks';

interface DestinationPickerProps {
  isOpen: boolean;
  /** A choice has been made and is being dealt with */
  isBusy?: boolean;
  /** Another dialog lies on top: Escape is meant for that one */
  isCovered?: boolean;
  onSelect: (locationId: string, path: string) => void;
  onCancel: () => void;
}

export const DestinationPicker: React.FC<DestinationPickerProps> = ({
  isOpen,
  isBusy,
  isCovered,
  onSelect,
  onCancel,
}) => {
  const { t } = useTranslation('transfer');
  const { t: tBrowser } = useTranslation('storage-browser');
  // Suppress notifications - this modal only appears when user is already browsing storage
  const { locations, failures, refreshLocations } = useStorageLocations({ suppressNotifications: true });
  const [selectedLocation, setSelectedLocation] = React.useState<string>('');
  const [currentPath, setCurrentPath] = React.useState<string>('');
  const [directories, setDirectories] = React.useState<FileEntry[]>([]);

  // Folder creation modal state
  const [isCreateFolderModalOpen, setIsCreateFolderModalOpen] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState('');

  // Note: Storage locations are loaded by useStorageLocations hook

  // Load directories when location or path changes
  React.useEffect(() => {
    if (selectedLocation) {
      storageService
        .listFiles(selectedLocation, currentPath)
        .then(({ files }) => {
          setDirectories(files.filter((f) => f.type === 'directory'));
        })
        .catch((error: unknown) => {
          console.error('Failed to list directories:', error);
          const message = error instanceof Error ? error.message : t('errors.unknown');
          notifyError(t('destination.loadError'), message);
        });
    }
  }, [selectedLocation, currentPath, t]);

  // The folder dialog on top goes with the picker
  React.useEffect(() => {
    if (!isOpen) {
      setIsCreateFolderModalOpen(false);
      setNewFolderName('');
    }
  }, [isOpen]);

  const newFolderProblem = newFolderName
    ? getFolderNameProblem(newFolderName, locations.find((loc) => loc.id === selectedLocation)?.type, currentPath)
    : null;

  const handleNavigateInto = (dir: FileEntry) => {
    setCurrentPath(dir.path);
  };

  const handleBreadcrumbClick = (path: string) => {
    setCurrentPath(path);
  };

  // Open create folder modal
  const handleCreateFolder = () => {
    setIsCreateFolderModalOpen(true);
  };

  const folderRequest = useOncePerDialog(isCreateFolderModalOpen);
  // Where the picker is now: an answer about another place is not for its list
  const shownPlace = React.useRef('');
  shownPlace.current = `${selectedLocation}\n${currentPath}`;

  // Handle folder creation confirmation
  const handleCreateFolderConfirm = async () => {
    if (!newFolderName || newFolderProblem) {
      return;
    }

    await folderRequest.run(async (isSameDialog) => {
      const place = shownPlace.current;
      try {
        await storageService.createDirectory(selectedLocation, folderPath(currentPath, newFolderName));

        // Refresh directory list
        const { files } = await storageService.listFiles(selectedLocation, currentPath);
        if (place === shownPlace.current) setDirectories(files.filter((f) => f.type === 'directory'));

        notifySuccess(
          t('destination.notifications.folderCreated.title'),
          t('destination.notifications.folderCreated.message', { name: newFolderName }),
        );

        // Close modal and reset state
        if (isSameDialog()) {
          setNewFolderName('');
          setIsCreateFolderModalOpen(false);
        }
      } catch (error: unknown) {
        console.error('Failed to create folder:', error);
        const data = (error as { response?: { data?: { error?: string; message?: string } } }).response?.data;
        const answer =
          data?.error === 'FolderExists'
            ? tBrowser('createFolder.exists', { folderName: newFolderName })
            : data?.message;
        const message = answer || (error instanceof Error ? error.message : t('errors.unknown'));
        notifyError(t('destination.notifications.folderCreateError'), message);
      }
    });
  };

  // Cancel folder creation
  const handleCreateFolderCancel = () => {
    setNewFolderName('');
    setIsCreateFolderModalOpen(false);
  };

  return (
    <>
      <Modal
        className="standard-modal"
        isOpen={isOpen}
        onClose={onCancel}
        // This dialog hears Escape before those opened after it, which are still there then
        onEscapePress={() => {
          if (!isCovered && !isCreateFolderModalOpen) onCancel();
        }}
        aria-labelledby="destination-picker-modal-title"
      >
        <ModalHeader labelId="destination-picker-modal-title" title={t('destination.title')} />
        <ModalBody>
          <Form>
            {hasFailures(failures) && <LocationsError failures={failures} onRetry={() => void refreshLocations()} />}
            <FormGroup label={t('destination.location')} isRequired>
              <FormSelect
                id="destination-location-select"
                aria-label={t('destination.selectLocation')}
                value={selectedLocation}
                onChange={(_event, value) => {
                  setSelectedLocation(value as string);
                  setCurrentPath('');
                }}
              >
                <FormSelectOption value="" label={t('destination.selectLocationPlaceholder')} isDisabled />
                {locations.map((loc) => (
                  <FormSelectOption
                    key={loc.id}
                    value={loc.id}
                    label={`${loc.name} (${loc.type.toUpperCase()})${!loc.available ? t('destination.unavailable') : ''}`}
                    isDisabled={!loc.available}
                  />
                ))}
              </FormSelect>
            </FormGroup>

            {selectedLocation && (
              <>
                <Breadcrumb aria-label={tBrowser('aria.breadcrumb')}>
                  <BreadcrumbItem>
                    <Button
                      variant="link"
                      className="breadcrumb-button"
                      onClick={() => handleBreadcrumbClick('')}
                      aria-label={t('destination.root')}
                    >
                      {t('destination.root')}
                    </Button>
                  </BreadcrumbItem>
                  {(currentPath.endsWith('/') ? currentPath.slice(0, -1) : currentPath)
                    .split('/')
                    .filter(Boolean)
                    .map((segment, i, segments) => (
                      <BreadcrumbItem key={i}>
                        <Button
                          variant="link"
                          className="breadcrumb-button"
                          onClick={() => handleBreadcrumbClick(segments.slice(0, i + 1).join('/') + '/')}
                          aria-label={segment}
                        >
                          {segment}
                        </Button>
                      </BreadcrumbItem>
                    ))}
                </Breadcrumb>

                <DataList aria-label={t('destination.directoryList')}>
                  {directories.map((dir) => (
                    <DataListItem key={dir.path}>
                      <DataListItemRow>
                        <DataListItemCells
                          dataListCells={[
                            <DataListCell key="name">
                              <Button
                                variant="link"
                                onClick={() => handleNavigateInto(dir)}
                                className="button-folder-link"
                              >
                                <FolderIcon /> {dir.name}
                              </Button>
                            </DataListCell>,
                          ]}
                        />
                      </DataListItemRow>
                    </DataListItem>
                  ))}
                </DataList>

                <Button variant="secondary" onClick={handleCreateFolder} icon={<PlusIcon />}>
                  {t('destination.createFolder')}
                </Button>
              </>
            )}
          </Form>
        </ModalBody>

        <ModalFooter>
          <Button
            key="select"
            variant="primary"
            onClick={() => onSelect(selectedLocation, currentPath)}
            isDisabled={!selectedLocation || isBusy}
            isLoading={isBusy}
            spinnerAriaValueText={t('translation:common.actions.loading')}
          >
            {t('destination.selectDestination')}
          </Button>
          <Button key="cancel" variant="link" onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>

      {/* Create Folder Modal */}
      <Modal
        className="standard-modal"
        isOpen={isCreateFolderModalOpen}
        onClose={handleCreateFolderCancel}
        variant="small"
        aria-labelledby="dest-create-folder-modal-title"
      >
        <ModalHeader labelId="dest-create-folder-modal-title" title={t('destination.newFolder.title')} />
        <ModalBody>
          <Form
            onSubmit={(event) => {
              event.preventDefault();
              if (newFolderName.length > 0 && !newFolderProblem) {
                handleCreateFolderConfirm();
              }
            }}
          >
            <FormGroup label={t('destination.newFolder.label')} isRequired fieldId="folder-name">
              <TextInput
                isRequired
                type="text"
                id="folder-name"
                name="folder-name"
                aria-describedby={newFolderProblem ? 'folder-name-helper' : undefined}
                placeholder={t('destination.newFolder.placeholder')}
                value={newFolderName}
                onChange={(_event, newFolderName) => setNewFolderName(newFolderName)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    if (newFolderName.length > 0 && !newFolderProblem) {
                      handleCreateFolderConfirm();
                    }
                  }
                }}
                validated={newFolderProblem ? 'error' : 'default'}
              />
              {newFolderProblem && (
                <FormHelperText>
                  <HelperText id="folder-name-helper">
                    <HelperTextItem variant="error">
                      {tBrowser(`createFolder.problems.${newFolderProblem}`)}
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              )}
            </FormGroup>
          </Form>
        </ModalBody>
        <ModalFooter>
          <Button
            key="create"
            variant="primary"
            onClick={handleCreateFolderConfirm}
            isDisabled={newFolderName.length < 1 || !!newFolderProblem || folderRequest.isRunning}
            isLoading={folderRequest.isRunning}
            spinnerAriaValueText={t('translation:common.actions.loading')}
          >
            {t('destination.create')}
          </Button>
          <Button key="cancel" variant="link" onClick={handleCreateFolderCancel}>
            {t('actions.cancel')}
          </Button>
        </ModalFooter>
      </Modal>
    </>
  );
};
